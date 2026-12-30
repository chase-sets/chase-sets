import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { CatalogServices } from "../../../support/authoring-support/services";
import { seedContext } from "../../../support/seed-support/context";
import type { ProductMeasureProfileInput } from "../domain/profile";

/** Without a measure a Product can be neither listed nor packed, so every game's singles have both. */
const cardGames = [
  ["pokemon", "Pokemon", catalogSeedIds.blueprints.pokemonCardSingle],
  ["magic", "Magic", catalogSeedIds.blueprints.magicCardPrint],
  ["one-piece", "One Piece", catalogSeedIds.blueprints.onePieceCardPrint],
  ["lorcana", "Lorcana", catalogSeedIds.blueprints.lorcanaCardPrint],
  ["yugioh", "Yu-Gi-Oh!", catalogSeedIds.blueprints.yugiohCardPrint],
] as const;

const { blueprints, categories, fields } = catalogSeedIds;
/**
 * An import records a sealed product's form in a field and puts every form in one Category, so the form is what
 * says the size. Seeded items record no form their game's imports use and are matched by Category instead.
 */
const sealedGames = [
  {
    game: "pokemon",
    name: "Pokemon",
    blueprintId: blueprints.pokemonSealedProduct,
    formWasCardVariant: true,
    packCategoryId: categories.boosterPacks,
    boxCategoryId: categories.boosterBoxes,
  },
  {
    game: "magic",
    name: "Magic",
    blueprintId: blueprints.magicSealedProduct,
    formWasCardVariant: true,
    // Earlier imports put every Magic sealed product in Booster Packs, so that Category says nothing about size.
    packCategoryId: null,
    boxCategoryId: categories.magicBoosterBoxes,
  },
  {
    game: "one-piece",
    name: "One Piece",
    blueprintId: blueprints.onePieceSealedProduct,
    formWasCardVariant: false,
    packCategoryId: null,
    boxCategoryId: categories.onePieceBoosterBoxes,
  },
  {
    game: "lorcana",
    name: "Lorcana",
    blueprintId: blueprints.lorcanaSealedProduct,
    formWasCardVariant: false,
    packCategoryId: null,
    boxCategoryId: categories.lorcanaBoosterBoxes,
  },
  {
    game: "yugioh",
    name: "Yu-Gi-Oh!",
    blueprintId: blueprints.yugiohSealedProduct,
    formWasCardVariant: false,
    packCategoryId: null,
    boxCategoryId: null,
  },
] as const;

const boosterPack = {
  precedence: 30,
  unitLengthInches: 5,
  unitWidthInches: 2.75,
  unitHeightInches: 0.18,
  unitWeightOunces: 0.9,
  physicalFlags: [],
  stackBehavior: "stackable-height",
  confidence: "conservative-estimate",
} as const;
const boosterBox = {
  precedence: 40,
  unitLengthInches: 5.5,
  unitWidthInches: 5,
  unitHeightInches: 2.75,
  unitWeightOunces: 27,
  physicalFlags: ["rigid"],
  stackBehavior: "non-stackable",
  confidence: "conservative-estimate",
} as const;

/**
 * The first size of each profile, for an environment that never had it. What an environment has is changed with the
 * operator tools: another value here does not reach it.
 */
export function seededProductMeasureProfiles(): readonly ProductMeasureProfileInput[] {
  const profiles: ProductMeasureProfileInput[] = [];
  const { form } = catalogSeedIds.dimensions;
  for (const [game, name, matchBlueprintId] of cardGames) {
    const profileId = `pmp_seed_${game.replaceAll("-", "_")}`;
    profiles.push({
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
    profiles.push({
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

  for (const { game, name, blueprintId, formWasCardVariant, packCategoryId, boxCategoryId } of sealedGames) {
    for (const [form, label, measure, categoryId] of [
      ["booster-pack", "booster pack", boosterPack, packCategoryId],
      ["booster-box", "booster box", boosterBox, boxCategoryId],
    ] as const) {
      const profileId = `pmp_seed_${`${game}-${form}`.replaceAll("-", "_")}`;
      // Items imported before the form had its own field still hold it as their Card Variant. This goes first, so
      // no moment of the seed leaves them without a measure.
      if (formWasCardVariant) {
        profiles.push({
          ...measure,
          profileId: `${profileId}_card_variant`,
          key: `${game}-${form}-card-variant`,
          name: `${name} ${label} by Card Variant`,
          matchBlueprintId: blueprintId,
          matchFieldValues: [{ fieldId: fields.cardVariant, value: form }],
        });
      }
      profiles.push({
        ...measure,
        profileId,
        key: `${game}-${form}`,
        name: `${name} ${label}`,
        matchBlueprintId: blueprintId,
        matchFieldValues: [{ fieldId: fields.sealedProductForm, value: form }],
      });
      if (!categoryId) continue;
      profiles.push({
        ...measure,
        profileId: `${profileId}_category`,
        key: `${game}-${form}-category`,
        name: `${name} ${label} by category`,
        matchBlueprintId: blueprintId,
        matchCategoryIds: [categoryId],
      });
    }
  }

  profiles.push({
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

  profiles.push({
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

  profiles.push({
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

  return profiles;
}

export async function seedProductMeasureProfiles(services: Pick<CatalogServices, "productMeasureProfiles">) {
  await services.productMeasureProfiles.seedProfiles(seededProductMeasureProfiles(), seedContext);
}
