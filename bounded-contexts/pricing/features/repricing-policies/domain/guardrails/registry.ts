import type { TcgplayerFloorEvidence } from "./tcgplayer-evidence-floor";
import type { ShippingEvidence, ShippingThresholdSettings, ShippingThresholdTrace } from "./shipping-threshold-snap";

export type RepricingGuardrail =
  | (Readonly<{ kind: "shipping-threshold-snap" }> & ShippingThresholdSettings)
  | Readonly<{ kind: "market-evidence-floor"; percentOfEstimate: number }>
  | Readonly<{ kind: "hopeless-forecast-hold" }>
  | Readonly<{ kind: "tcgplayer-evidence-floor"; percentOfMarket: number; centsLess: number }>;

type UnavailableEvidence = Readonly<{
  state: "stale" | "absent" | "currency-incomplete" | "currency-mismatch";
}>;

export type GuardrailCurveSummary =
  | UnavailableEvidence
  | Readonly<{
      state: "present";
      currencyCode: string;
      points: readonly Readonly<{ amountCents: bigint; medianSellDays: number | null; hopeless: boolean }>[];
    }>;

/** Resolved evidence captured by the engine; no guardrail reads a provider or derives freshness. */
export type GuardrailContext = Readonly<{
  currencyCode: string;
  sellerAccountId: string;
  currentCents: bigint;
  targetCents: bigint;
  resolvedAnchorSource: string;
  parameters: Readonly<Record<string, number>> | ShippingThresholdSettings;
  shipping?: ShippingEvidence;
  marketEstimate: UnavailableEvidence | Readonly<{ state: "present"; currencyCode: string; amountCents: bigint }>;
  otherSellerHardAsks: readonly Readonly<{
    sellerAccountId: string;
    pricingMode: "hard" | "derived";
    currencyCode: string | null;
    amountCents: bigint;
  }>[];
  hardAskOutlierPriceRatio: number;
  curve: GuardrailCurveSummary;
  /** Only for rules with a TCGplayer evidence floor, and only while the seller's export has a fresh market price. */
  tcgplayerFloor?: TcgplayerFloorEvidence | null;
}>;

export type GuardrailOutcome =
  | Readonly<{ outcome: "comparison"; trace: ShippingThresholdTrace }>
  | Readonly<{ outcome: "hold"; reason: "hopeless-forecast-hold" }>
  | Readonly<{ outcome: "clamp"; amountCents: bigint }>
  | Readonly<{ outcome: "inert" }>;

export type GuardrailParameterValidation =
  | Readonly<{ kind: "valid"; parameters: GuardrailContext["parameters"] }>
  | Readonly<{ kind: "rejected"; reason: "guardrail-parameter-unknown" | "guardrail-parameter-out-of-bounds" }>;

export type GuardrailDefinition = Readonly<{
  kind: RepricingGuardrail["kind"];
  version: number;
  slot: "pre-offset" | "post-max-move" | "shipping-threshold";
  validateParameters(parameters: Readonly<Record<string, unknown>>): GuardrailParameterValidation;
  /** Parameters have passed validateParameters before the engine builds this context. */
  apply(context: GuardrailContext): GuardrailOutcome;
}>;

/** A kind has one registered definition; ordered authored entries are never reordered here. */
export function createGuardrailRegistry(initial: readonly GuardrailDefinition[] = []) {
  const definitions = new Map<string, GuardrailDefinition>();
  const registerGuardrail = (definition: GuardrailDefinition): void => {
    if (definitions.has(definition.kind)) throw new Error(`guardrail-duplicate-kind: ${definition.kind}`);
    if (!Number.isSafeInteger(definition.version) || definition.version < 1)
      throw new Error(`guardrail-version-invalid: ${definition.kind}`);
    definitions.set(definition.kind, definition);
  };
  initial.forEach(registerGuardrail);
  return {
    registerGuardrail,
    resolve: (kind: string): GuardrailDefinition | null => definitions.get(kind) ?? null,
  };
}
