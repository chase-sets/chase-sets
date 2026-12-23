/**
 * A Magic card's foil finish. Each finish is its own Catalog Item, so a provider record that lists
 * several becomes one observation per finish. `key` ends the finish's source keys and is its card
 * variant key.
 */
export type MagicCardFinish = Readonly<{ key: "foil" | "etched"; variant: string }>;

/** The card variant label of a nonfoil. Its variant key is `standard`, and it keeps the card's plain source keys. */
export const magicNonfoilLabel = "Nonfoil";

const foilFinishes: readonly MagicCardFinish[] = [
  { key: "foil", variant: "Foil" },
  { key: "etched", variant: "Etched Foil" },
];

/**
 * The finishes a card is printed in, nonfoil (null) first. A card whose finishes are missing or
 * unknown is recorded once, as nonfoil.
 */
export function magicCardFinishes(listed: readonly string[] | undefined): readonly (MagicCardFinish | null)[] {
  const finishes = foilFinishes.filter(({ key }) => listed?.includes(key));
  return finishes.length === 0 || listed?.includes("nonfoil") ? [null, ...finishes] : finishes;
}
