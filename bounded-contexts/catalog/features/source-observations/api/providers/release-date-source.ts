import type { SourceObservationNormalizedKind } from "../../domain/domain";

/** Whether a release date is the card's or product's own, or the date of the set it belongs to. */
export type ReleaseDateSource = "own" | "set";

/**
 * What each provider's `releaseDate`, and the `releaseYear` read from it, describes. A provider and
 * kind that is not listed has no known meaning, so its date never gives way to another one.
 */
const releaseDateSources: Readonly<
  Record<string, Readonly<Partial<Record<SourceObservationNormalizedKind, ReleaseDateSource>>>>
> = {
  lorcanajson: { "lorcana-card-print": "set", "lorcana-set-reference": "set" },
  // The Lorcast adapter reads a card's date only from the card, never from its set.
  lorcast: { "lorcana-card-print": "own", "lorcana-set-reference": "set" },
  mtgjson: { "magic-card-print": "set", "magic-set-reference": "set" },
  scrydex: {
    "lorcana-card-print": "set",
    "lorcana-set-reference": "set",
    "lorcana-sealed-product": "set",
    "one-piece-card-print": "set",
    "one-piece-set-reference": "set",
    "one-piece-sealed-product": "set",
    // The Scryfall-style card fixture carries Scryfall's own card date.
    "magic-card-print": "own",
  },
  scryfall: { "magic-card-print": "own" },
  tcgdex: { "pokemon-card": "set" },
  // TCGplayer single cards carry no date.
  tcgplayer: { "lorcana-sealed-product": "set", "magic-sealed-product": "set", "pokemon-sealed-product": "set" },
  ygojson: { "yugioh-set-reference": "set", "yugioh-sealed-product": "own" },
  ygoprodeck: { "yugioh-card-print": "set", "yugioh-set-reference": "set" },
};

export function releaseDateSource(
  providerKey: string,
  kind: SourceObservationNormalizedKind,
): ReleaseDateSource | undefined {
  return releaseDateSources[providerKey.trim().toLowerCase()]?.[kind];
}
