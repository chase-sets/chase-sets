import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { CatalogServices } from "../../../support/authoring-support/services";

/** Without a measure a Product can be neither listed nor packed, so every game's singles have both. */
const cardGames = [
  ["pokemon", "Pokemon", catalogSeedIds.blueprints.pokemonCardSingle],
  ["magic", "Magic", catalogSeedIds.blueprints.magicCardPrint],
  ["one-piece", "One Piece", catalogSeedIds.blueprints.onePieceCardPrint],
  ["lorcana", "Lorcana", catalogSeedIds.blueprints.lorcanaCardPrint],
  ["yugioh", "Yu-Gi-Oh!", catalogSeedIds.blueprints.yugiohCardPrint],
] as const;

export async function seedProductMeasureProfiles(services: CatalogServices) {
  const { form } = catalogSeedIds.dimensions;
  for (const [game, name, matchBlueprintId] of cardGames) {
    const profileId = `pmp_seed_${game.replaceAll("-", "_")}`;
    await services.productMeasures.upsertProfile({
      profileId: `${profileId}_raw_single`,
      key: `${game}-raw-single`,
      name: `${name} raw single`,
      matchBlueprintId,
      matchSelectedOptions: [{ dimensionId: form.dimensionId, optionId: form.optionIds.raw }],
      precedence: 10,
      unitLengthInches: 3.5,
      unitWidthInches: 2.5,
      unitHeightInches: 0.012,
      unitWeightOunces: 0.064,
      physicalFlags: ["bendable"],
      stackBehavior: "stackable-thickness",
      confidence: "conservative-estimate",
    });
    await services.productMeasures.upsertProfile({
      profileId: `${profileId}_graded_slab`,
      key: `${game}-graded-slab`,
      name: `${name} graded slab`,
      matchBlueprintId,
      matchSelectedOptions: [{ dimensionId: form.dimensionId, optionId: form.optionIds.graded }],
      precedence: 25,
      unitLengthInches: 5.375,
      unitWidthInches: 3.25,
      unitHeightInches: 0.375,
      unitWeightOunces: 2.4,
      physicalFlags: ["rigid"],
      stackBehavior: "stackable-height",
      confidence: "conservative-estimate",
    });
  }

  await services.productMeasures.upsertProfile({
    profileId: "pmp_seed_pokemon_psa_slab",
    key: "pokemon-psa-slab",
    name: "Pokemon PSA slab",
    matchBlueprintId: catalogSeedIds.blueprints.pokemonCardSingle,
    matchSelectedOptions: [
      {
        dimensionId: catalogSeedIds.dimensions.form.dimensionId,
        optionId: catalogSeedIds.dimensions.form.optionIds.graded,
      },
      {
        dimensionId: catalogSeedIds.dimensions.gradingCompany.dimensionId,
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.psa,
      },
    ],
    precedence: 20,
    unitLengthInches: 5.375,
    unitWidthInches: 3.25,
    unitHeightInches: 0.375,
    unitWeightOunces: 2.4,
    physicalFlags: ["rigid"],
    stackBehavior: "stackable-height",
    confidence: "conservative-estimate",
  });

  await services.productMeasures.upsertProfile({
    profileId: "pmp_seed_pokemon_booster_pack",
    key: "pokemon-booster-pack",
    name: "Pokemon booster pack",
    matchBlueprintId: catalogSeedIds.blueprints.pokemonSealedProduct,
    matchCategoryIds: [catalogSeedIds.categories.boosterPacks],
    precedence: 30,
    unitLengthInches: 5,
    unitWidthInches: 2.75,
    unitHeightInches: 0.18,
    unitWeightOunces: 0.9,
    physicalFlags: [],
    stackBehavior: "stackable-height",
    confidence: "conservative-estimate",
  });

  await services.productMeasures.upsertProfile({
    profileId: "pmp_seed_pokemon_booster_box",
    key: "pokemon-booster-box",
    name: "Pokemon booster box",
    matchBlueprintId: catalogSeedIds.blueprints.pokemonSealedProduct,
    matchCategoryIds: [catalogSeedIds.categories.boosterBoxes],
    precedence: 40,
    unitLengthInches: 5.5,
    unitWidthInches: 5,
    unitHeightInches: 2.75,
    unitWeightOunces: 27,
    physicalFlags: ["rigid"],
    stackBehavior: "non-stackable",
    confidence: "conservative-estimate",
  });

  await services.productMeasures.upsertProfile({
    profileId: "pmp_seed_pokemon_elite_trainer_box",
    key: "pokemon-elite-trainer-box",
    name: "Pokemon Elite Trainer Box",
    matchBlueprintId: catalogSeedIds.blueprints.pokemonSealedProduct,
    matchCategoryIds: [catalogSeedIds.categories.eliteTrainerBoxes],
    precedence: 50,
    unitLengthInches: 7.5,
    unitWidthInches: 6.5,
    unitHeightInches: 3.5,
    unitWeightOunces: 32,
    physicalFlags: ["rigid"],
    stackBehavior: "non-stackable",
    confidence: "conservative-estimate",
  });

  await services.productMeasures.upsertProfile({
    profileId: "pmp_seed_magic_psa_slab",
    key: "magic-psa-slab",
    name: "Magic PSA slab",
    matchBlueprintId: catalogSeedIds.blueprints.magicCardPrint,
    matchSelectedOptions: [
      {
        dimensionId: catalogSeedIds.dimensions.form.dimensionId,
        optionId: catalogSeedIds.dimensions.form.optionIds.graded,
      },
      {
        dimensionId: catalogSeedIds.dimensions.gradingCompany.dimensionId,
        optionId: catalogSeedIds.dimensions.gradingCompany.optionIds.psa,
      },
    ],
    precedence: 20,
    unitLengthInches: 5.375,
    unitWidthInches: 3.25,
    unitHeightInches: 0.375,
    unitWeightOunces: 2.4,
    physicalFlags: ["rigid"],
    stackBehavior: "stackable-height",
    confidence: "conservative-estimate",
  });

  await services.productMeasures.upsertProfile({
    profileId: "pmp_seed_magic_booster_pack",
    key: "magic-booster-pack",
    name: "Magic booster pack",
    matchBlueprintId: catalogSeedIds.blueprints.magicSealedProduct,
    matchCategoryIds: [catalogSeedIds.categories.magicBoosterPacks],
    precedence: 30,
    unitLengthInches: 5,
    unitWidthInches: 2.75,
    unitHeightInches: 0.18,
    unitWeightOunces: 0.9,
    physicalFlags: [],
    stackBehavior: "stackable-height",
    confidence: "conservative-estimate",
  });

  await services.productMeasures.upsertProfile({
    profileId: "pmp_seed_magic_booster_box",
    key: "magic-booster-box",
    name: "Magic booster box",
    matchBlueprintId: catalogSeedIds.blueprints.magicSealedProduct,
    matchCategoryIds: [catalogSeedIds.categories.magicBoosterBoxes],
    precedence: 40,
    unitLengthInches: 5.5,
    unitWidthInches: 5,
    unitHeightInches: 2.75,
    unitWeightOunces: 27,
    physicalFlags: ["rigid"],
    stackBehavior: "non-stackable",
    confidence: "conservative-estimate",
  });

  await services.productMeasures.upsertProfile({
    profileId: "pmp_seed_one_piece_booster_box",
    key: "one-piece-booster-box",
    name: "One Piece booster box",
    matchBlueprintId: catalogSeedIds.blueprints.onePieceSealedProduct,
    matchCategoryIds: [catalogSeedIds.categories.onePieceBoosterBoxes],
    precedence: 40,
    unitLengthInches: 5.5,
    unitWidthInches: 5,
    unitHeightInches: 2.75,
    unitWeightOunces: 27,
    physicalFlags: ["rigid"],
    stackBehavior: "non-stackable",
    confidence: "conservative-estimate",
  });
}
