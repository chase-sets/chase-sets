import type { GuardrailDefinition } from "./registry";

/** In US dollars and in the listing's own condition; only the market price is in cents. */
export type TcgplayerFloorEvidence = Readonly<{
  marketCents: number;
  lowestSaleAmount: number | null;
  secondAskAmount: number | null;
}>;

const bounds = { percentOfMarket: [50, 100], centsLess: [0, 1_000] } as const;

/**
 * The parity app's floor (`marketplace_price.rs`): a share of TCGplayer's market price less a few cents, lowered to the
 * lowest recent sale and to the second-cheapest ask of the same condition when the card really goes for less. The
 * market price only bounds a price that came from sales. Without it nothing does.
 */
export const tcgplayerEvidenceFloor: GuardrailDefinition = {
  kind: "tcgplayer-evidence-floor",
  version: 1,
  slot: "post-max-move",
  validateParameters(parameters) {
    if (Object.keys(parameters).some((key) => !Object.hasOwn(bounds, key)))
      return { kind: "rejected", reason: "guardrail-parameter-unknown" };
    const { percentOfMarket, centsLess } = parameters;
    const within = (value: unknown, [minimum, maximum]: readonly [number, number]): value is number =>
      typeof value === "number" && value >= minimum && value <= maximum;
    return within(percentOfMarket, bounds.percentOfMarket) &&
      within(centsLess, bounds.centsLess) &&
      Number.isInteger(centsLess)
      ? { kind: "valid", parameters: { percentOfMarket, centsLess } }
      : { kind: "rejected", reason: "guardrail-parameter-out-of-bounds" };
  },
  apply({ tcgplayerFloor, targetCents, parameters }) {
    if (!tcgplayerFloor) return { outcome: "inert" };
    const { percentOfMarket, centsLess } = parameters as Readonly<Record<string, number>>;
    const floor = [tcgplayerFloor.lowestSaleAmount, tcgplayerFloor.secondAskAmount]
      .filter((amount) => amount !== null && amount > 0)
      .reduce<number>(
        (lowest, amount) => Math.min(lowest, amount! * 100),
        (tcgplayerFloor.marketCents * percentOfMarket!) / 100 - centsLess!,
      );
    const amountCents = BigInt(Math.round(floor));
    return amountCents > targetCents ? { outcome: "clamp", amountCents } : { outcome: "inert" };
  },
};
