import type { PostagePolicy } from "@chase-sets/product-measures";
import type { ChannelPostageService } from "./postage";

/** The USPS services a seller can send expedited orders with. */
export const expeditedServices = ["Priority", "GroundAdvantage"] as const satisfies readonly ChannelPostageService[];
export type ExpeditedService = (typeof expeditedServices)[number];

/**
 * How a seller packs and sends every channel's orders. Until a seller saves their own, the active
 * postage policy decides, as it does when an order arrives.
 */
export type ChannelShippingPreferences = Readonly<{
  /** The most cards they send in one letter. */
  maxLetterCards: number;
  /** What a letter weighs without its cards, in ounces. */
  envelopeWeightOunces: number;
  /** What a parcel weighs without its contents, in ounces. */
  parcelPackingWeightOunces: number;
  expeditedService: ExpeditedService;
}>;

export type WeightRange = Readonly<{ min: number; max: number }>;

/** What a seller can choose, and the postage policy's own rules, which no choice changes. */
export type ChannelShippingLimits = Readonly<{
  maxLetterCards: number;
  envelopeWeightOunces: WeightRange;
  parcelPackingWeightOunces: WeightRange;
  letterWeightOunces: number;
  letterThicknessInches: number;
  /** An order of this product value or more, in US dollars, always ships tracked. */
  trackedFromAmount: number;
  signatureFromAmount: number | null;
  insuranceFromAmount: number | null;
}>;

/** One ordinary trading card, as Catalog measures a card it knows nothing more about. */
const cardThicknessInches = 0.012;
/** An order of 50 US dollars or more never ships untracked, whatever the policy says. */
const letterValueLimit = 50;
/** Leaves room for cards under the letter weight limit. */
const envelopeRoomOunces = 0.5;
const minPackingOunces = 0.1;
const maxParcelPackingOunces = 32;

const tenths = (value: number) => Math.round(value * 10) / 10;

export function standardShippingPreferences(policy: PostagePolicy): ChannelShippingPreferences {
  return {
    maxLetterCards: policy.maxLetterUnits,
    envelopeWeightOunces: policy.letterEnvelopeWeightOunces,
    parcelPackingWeightOunces: policy.parcelPackagingWeightOunces,
    expeditedService: "Priority",
  };
}

export function shippingLimits(policy: PostagePolicy): ChannelShippingLimits {
  return {
    // More cards than fit the thickness limit never ship as a letter, so none can be asked for.
    maxLetterCards: Math.max(
      1,
      policy.maxLetterUnits,
      Math.floor(policy.maxLetterThicknessInches / cardThicknessInches),
    ),
    envelopeWeightOunces: {
      min: minPackingOunces,
      max: Math.max(policy.letterEnvelopeWeightOunces, tenths(policy.maxLetterWeightOunces - envelopeRoomOunces)),
    },
    parcelPackingWeightOunces: {
      min: minPackingOunces,
      max: Math.max(policy.parcelPackagingWeightOunces, maxParcelPackingOunces),
    },
    letterWeightOunces: policy.maxLetterWeightOunces,
    letterThicknessInches: policy.maxLetterThicknessInches,
    trackedFromAmount: Math.min(policy.maxLetterDeclaredValueAmount, letterValueLimit),
    signatureFromAmount: policy.signatureRequiredDeclaredValueAmount,
    insuranceFromAmount: policy.insuranceRequiredDeclaredValueAmount,
  };
}

const fields = ["maxLetterCards", "envelopeWeightOunces", "parcelPackingWeightOunces", "expeditedService"] as const;

/** A weight a kitchen or postal scale reads: a finite number of tenths of an ounce. */
function weight(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && Math.abs(tenths(value) - value) < 1e-9;
}

/** The preferences exactly as sent, or null when they are not a whole, well-formed set. */
export function parseShippingPreferences(input: unknown): ChannelShippingPreferences | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const value = input as Record<string, unknown>;
  if (Object.keys(value).length !== fields.length || !fields.every((field) => field in value)) return null;
  const { maxLetterCards, envelopeWeightOunces, parcelPackingWeightOunces, expeditedService } = value;
  if (
    !Number.isSafeInteger(maxLetterCards) ||
    (maxLetterCards as number) < 1 ||
    !weight(envelopeWeightOunces) ||
    envelopeWeightOunces <= 0 ||
    !weight(parcelPackingWeightOunces) ||
    parcelPackingWeightOunces <= 0 ||
    !expeditedServices.includes(expeditedService as ExpeditedService)
  )
    return null;
  return {
    maxLetterCards: maxLetterCards as number,
    envelopeWeightOunces,
    parcelPackingWeightOunces,
    expeditedService: expeditedService as ExpeditedService,
  };
}

/** The first preference the limits do not allow, or null when every one is allowed. */
export function overLimit(
  preferences: ChannelShippingPreferences,
  limits: ChannelShippingLimits,
): Exclude<keyof ChannelShippingPreferences, "expeditedService"> | null {
  if (preferences.maxLetterCards > limits.maxLetterCards) return "maxLetterCards";
  for (const field of ["envelopeWeightOunces", "parcelPackingWeightOunces"] as const)
    if (preferences[field] < limits[field].min || preferences[field] > limits[field].max) return field;
  return null;
}

export function samePreferences(left: ChannelShippingPreferences, right: ChannelShippingPreferences) {
  return fields.every((field) => left[field] === right[field]);
}

/**
 * The postage policy a package is planned with: the seller's packing replaces the policy's own, and
 * every carrier and value rule stays the policy's. `letterCards` stands in for the seller's limit
 * when they chose one package's service themselves.
 */
export function preferredPolicy(
  policy: PostagePolicy,
  preferences: ChannelShippingPreferences | undefined,
  letterCards?: number,
): PostagePolicy {
  return {
    ...policy,
    ...(preferences
      ? {
          maxLetterUnits: preferences.maxLetterCards,
          letterEnvelopeWeightOunces: preferences.envelopeWeightOunces,
          parcelPackagingWeightOunces: preferences.parcelPackingWeightOunces,
        }
      : {}),
    ...(letterCards === undefined ? {} : { maxLetterUnits: letterCards }),
  };
}
