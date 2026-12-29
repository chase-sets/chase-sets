import type { SourceObservationNormalizedKind } from "./domain";

/** Observations that describe a set or pack. A candidate made only of these never becomes a Catalog Item. */
export const referenceObservationKinds: readonly SourceObservationNormalizedKind[] = [
  "magic-set-reference",
  "yugioh-set-reference",
  "yugioh-pack-reference",
  "one-piece-set-reference",
  "lorcana-set-reference",
];
