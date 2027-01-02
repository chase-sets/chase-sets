import type { DomainEvent } from "@chase-sets/event-core";
import type { Forecast } from "../../forecast-ledger/domain/forecast-kinds";
import type {
  RepricingAnchorTrace,
  RepricingClampTrace,
  RepricingExhaustedAnchor,
  RepricingListingEvaluation,
} from "./evaluate";

export const repricingPolicyEvaluatedEventType = "pricing.repricing-policy.evaluated" as const;

export type RepricingRoundDirection = "up" | "down";

export type RepricingEvaluationSkipReason =
  | "within-tolerance"
  | "anchor-chain-exhausted"
  | "terminal-hold"
  | "terminal-pause"
  | "terminal-notify-only"
  | "currency-input-incomplete-or-mismatched"
  | "budget-exhausted"
  | "manual-edit-conflict"
  | "domain-no-op"
  | "policy-precondition-failed"
  | "spiral-breaker-frozen"
  | "resume-hysteresis"
  | "repause-cooldown"
  | "command-error"
  | "hopeless-forecast-hold"
  | "listed-on-ebay";

export type RepricingGoalInputs = Readonly<{
  curveVersion: number | null;
  economicsResolved: number;
  economicsUnavailable: number;
}>;

/**
 * Every registered Forecast Kind's forecast at an evaluated price, by kind
 * name, fixed when the price is evaluated; absent from evaluations recorded
 * before forecasts were fixed.
 */
export type RepricingPriceForecasts = Readonly<Record<string, Forecast>>;

/** The outer goal identifies the substitution; the resolved anchor may belong to a fallback goal. */
export type ShadowGoalTrace = Readonly<{
  goalId: string;
  goalVersion: number;
  anchorIndex: number;
  forecasts?: RepricingPriceForecasts;
}> &
  (
    | Readonly<{
        curveVersion: number | null;
        targetPriceAmount: string | null;
        action: RepricingListingEvaluation["action"];
        skipReason: RepricingListingEvaluation["skipReason"];
        anchor: RepricingAnchorTrace | null;
        flags: RepricingListingEvaluation["flags"];
        skipped: null;
      }>
    | Readonly<{
        curveVersion: null;
        targetPriceAmount: null;
        action: null;
        skipReason: null;
        anchor: null;
        flags: readonly never[];
        skipped: "parameters-incompatible";
      }>
  );

export type RepricingPolicyListingTrace = Readonly<{
  listingId: string;
  currentPriceAmount: string;
  targetPriceAmount: string | null;
  /** In a dry run only: the target a price held back by its movement limit would have without that limit. */
  unlimitedTargetAmount?: string;
  /** In a dry run only: the listing is still a draft, which live rounds leave alone. */
  draft?: true;
  ruleIndex: number;
  anchor: RepricingAnchorTrace | null;
  exhaustedAnchors: readonly RepricingExhaustedAnchor[];
  clamps: RepricingClampTrace;
  shippingThresholdSnap?: RepricingListingEvaluation["shippingThresholdSnap"];
  flags: readonly string[];
  /** Which market input priced this listing, when known. */
  marketSource?: "seller-tcgplayer" | "chase-sets-baseline";
  frozenUntil?: string;
  /** The listing's quantity when it was evaluated; absent from evaluations recorded before it was traced. */
  quantity?: number;
  /**
   * The listing's price currency when it was evaluated, which a changed price was applied in, so the
   * outcome keeps it after the listing's currency is later edited; absent from evaluations recorded
   * before it was traced and for a listing without one.
   */
  priceCurrencyCode?: string;
  /** Recorded at a target price read back by a goal. */
  forecasts?: RepricingPriceForecasts;
  shadow?: readonly ShadowGoalTrace[];
  /** The round's Portfolio Plan the listing belongs to; absent when no portfolio goal anchors it. */
  portfolioPlanId?: string;
  outcome: "changed" | "skipped" | "pause-requested" | "notify-only";
  skipReason: RepricingEvaluationSkipReason | null;
}>;

export type RepricingPolicyEvaluatedEvent = DomainEvent<
  typeof repricingPolicyEvaluatedEventType,
  Readonly<{
    schemaVersion: 1;
    evaluationId: string;
    policyId: string;
    policyRevision: string;
    sellerAccountId: string;
    catalogItemId: string;
    productId: string;
    trigger: Readonly<{
      kind: "market-price-estimated" | "competing-ask-changed" | "daily-drift-sweep";
      eventId: string;
      signalVersion: string;
      occurredAt: string;
    }>;
    listingsEvaluated: number;
    listingsChanged: number;
    listingsSkipped: number;
    listings: readonly RepricingPolicyListingTrace[];
    /** Recorded when the policy reads the Demand Curve: its version, and this policy's Economics resolutions. */
    goalInputs?: RepricingGoalInputs;
    spiralBreaker?: Readonly<{ tripped: boolean; frozenUntil: string }>;
    signalToEvaluationLatencyMs: number;
    evaluatedAt: string;
  }>
>;
