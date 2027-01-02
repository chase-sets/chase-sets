import type { GuardrailDefinition } from "./registry";

/**
 * Raises a target below TCGplayer's low price to that price. It runs before the movement limit, so a card far below
 * the low price still gets there in steps. Without a fresh low price it does nothing. The low price may be the
 * seller's own listing; a card that is already the cheapest then goes no lower.
 */
export const tcgplayerLowPriceFloor: GuardrailDefinition = {
  kind: "tcgplayer-low-price-floor",
  version: 1,
  slot: "pre-max-move",
  validateParameters: (parameters) =>
    Object.keys(parameters).length === 0
      ? { kind: "valid", parameters: {} }
      : { kind: "rejected", reason: "guardrail-parameter-unknown" },
  apply: ({ tcgplayerLowCents, targetCents }) =>
    typeof tcgplayerLowCents === "bigint" && targetCents < tcgplayerLowCents
      ? { outcome: "clamp", amountCents: tcgplayerLowCents }
      : { outcome: "inert" },
};
