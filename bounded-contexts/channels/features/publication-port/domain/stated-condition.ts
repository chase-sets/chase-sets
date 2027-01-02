import { catalogSeedIds } from "@chase-sets/catalog-seed/ids";

const { condition } = catalogSeedIds.dimensions;

/** Conditions other marketplaces have no value for. Each goes out as the closest one that is not better. */
const unlisted: ReadonlyMap<string, string> = new Map([
  [condition.optionIds.pristine, "Pristine"],
  [condition.optionIds.mint, "Mint"],
]);

/** The words every marketplace listing states a card's real condition with, in its title and description. */
export type StatedCondition = Readonly<{ title: string; description: string }>;

/**
 * What a listing has to say when the marketplace has no value for this ungraded card's condition.
 * `marketplace.listedAs` is its name for the condition the card is listed under.
 */
export function stateCondition(
  options: readonly Readonly<{ dimensionId: string; optionId: string }>[],
  marketplace: Readonly<{ name: string; listedAs: string }>,
): StatedCondition | null {
  const chosen = options.find(({ dimensionId }) => dimensionId === condition.dimensionId);
  const name = chosen && unlisted.get(chosen.optionId);
  if (!name) return null;
  return {
    title: `${name} condition`,
    description: `This card is in ${name} condition. ${marketplace.name} has no ${name} option for ungraded cards, so it is listed as ${marketplace.listedAs}.`,
  };
}
