import { catalogSeedIds } from "@chase-sets/catalog-seed";
import type { CatalogServices } from "../../../support/authoring-support/services";
import { seedContext } from "../../../support/seed-support/context";
import type { ProductMeasureProfileInput } from "../domain/profile";

/** Without a measure a Product can be neither listed nor packed, so every game's singles have both. So do cards of no game. */
const cardGames = [
  ["pokemon", "Pokemon", catalogSeedIds.blueprints.pokemonCardSingle],
  ["magic", "Magic", catalogSeedIds.blueprints.magicCardPrint],
  ["one-piece", "One Piece", catalogSeedIds.blueprints.onePieceCardPrint],
  ["lorcana", "Lorcana", catalogSeedIds.blueprints.lorcanaCardPrint],
  ["yugioh", "Yu-Gi-Oh!", catalogSeedIds.blueprints.yugiohCardPrint],
  ["collectible-card", "Collectible card", catalogSeedIds.blueprints.collectibleCard],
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
    packCategoryId: categories.boosterPacks,
    packSize: {},
    boxCategoryId: categories.boosterBoxes,
    boxSize: {},
  },
  {
    game: "magic",
    name: "Magic",
    blueprintId: blueprints.magicSealedProduct,
    // Earlier imports put every Magic sealed product in Booster Packs, so that Category says nothing about size.
    packCategoryId: null,
    // The largest draft, set, play or collector booster Wizards of the Coast lists, other than those given no form.
    packSize: {
      unitLengthInches: 5.3,
      unitWidthInches: 2.8,
      unitHeightInches: 0.3,
      unitWeightOunces: 1.2,
      confidence: "provider",
    },
    boxCategoryId: categories.magicBoosterBoxes,
    // The largest draft, set or play booster display Wizards of the Coast lists.
    boxSize: {
      unitLengthInches: 10.4,
      unitWidthInches: 5.2,
      unitHeightInches: 4.1,
      unitWeightOunces: 39.4,
      confidence: "provider",
    },
  },
  {
    game: "one-piece",
    name: "One Piece",
    blueprintId: blueprints.onePieceSealedProduct,
    packCategoryId: null,
    packSize: {},
    boxCategoryId: categories.onePieceBoosterBoxes,
    boxSize: {},
  },
  {
    game: "lorcana",
    name: "Lorcana",
    blueprintId: blueprints.lorcanaSealedProduct,
    packCategoryId: null,
    packSize: {},
    boxCategoryId: categories.lorcanaBoosterBoxes,
    // Ravensburger lists the 24 pack display at 3.9 x 20.7 x 12.7 cm (ravensburger.de, item 11090043, 2026-12-31).
    boxSize: { unitLengthInches: 8.2, unitWidthInches: 5, unitHeightInches: 1.6 },
  },
  {
    game: "yugioh",
    name: "Yu-Gi-Oh!",
    blueprintId: blueprints.yugiohSealedProduct,
    packCategoryId: null,
    packSize: {},
    boxCategoryId: null,
    boxSize: {},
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
 * Sizes the maker states: each side and the weight are the largest it lists for the products of that form, rounded up
 * to a tenth. The listings, read on 2026-12-31, are in docs/product-measures.md. "provider" marks a size nobody here
 * measured, so a measured one may take its place. A form whose maker states no size has none here.
 */
const makerSizes = {
  magic: [
    ["commander-deck", "Commander deck", 7.8, 7.6, 3.4, 14],
    ["bundle", "bundle", 7.8, 6.5, 3.6, 30.8],
    ["starter-kit", "starter kit", 7.7, 7.1, 2.1, 12.9],
    ["collector-booster-box", "collector booster box", 5.6, 5.4, 1.5, 14.5],
  ],
  lorcana: [
    ["starter-deck", "starter deck", 7.1, 3.9, 1.2, 6.7],
    ["trove", "Illumineer's Trove", 6.3, 6.2, 4, 16.7],
    ["gift-set", "gift set", 11.8, 9.1, 3.2, 10.2],
  ],
  pokemon: [],
  "one-piece": [],
  yugioh: [],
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

  for (const { game, name, blueprintId, packCategoryId, packSize, boxCategoryId, boxSize } of sealedGames) {
    for (const [form, label, measure, categoryId] of [
      ["booster-pack", "booster pack", { ...boosterPack, ...packSize }, packCategoryId],
      ["booster-box", "booster box", { ...boosterBox, ...boxSize }, boxCategoryId],
    ] as const) {
      const profileId = `pmp_seed_${`${game}-${form}`.replaceAll("-", "_")}`;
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
    for (const [form, label, unitLengthInches, unitWidthInches, unitHeightInches, unitWeightOunces] of makerSizes[game])
      profiles.push({
        profileId: `pmp_seed_${`${game}-${form}`.replaceAll("-", "_")}`,
        key: `${game}-${form}`,
        name: `${name} ${label}`,
        matchBlueprintId: blueprintId,
        matchFieldValues: [{ fieldId: fields.sealedProductForm, value: form }],
        precedence: 40,
        unitLengthInches,
        unitWidthInches,
        unitHeightInches,
        unitWeightOunces,
        physicalFlags: ["rigid"],
        stackBehavior: "non-stackable",
        confidence: "provider",
      });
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
