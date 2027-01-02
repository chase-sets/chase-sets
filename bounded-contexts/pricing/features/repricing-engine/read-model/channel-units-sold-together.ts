// Issue: https://github.com/chase-sets/chase-sets/issues/15574
import {
  nearbyShippingSamples,
  shippingThresholdsWithOwnCosts,
  usesShippingThreshold,
  type ShippingBaskets,
} from "../../repricing-policies/domain/guardrails/shipping-threshold-snap";
import { sha256 } from "../../repricing-policies/domain/portfolio/portfolio";
import type { RepricingRoundListing } from "./queries";

type Samples = ShippingBaskets["samples"];

/** What else was in the TCGplayer orders a seller's units sold in, for units priced within one of the ranges. */
export type ChannelUnitsSoldTogetherReader = (
  input: Readonly<{
    accountId: string;
    since: string;
    asOf: string;
    unitCents: readonly Readonly<{ minimum: number; maximum: number }>[];
  }>,
) => Promise<Samples>;

/** TCGplayer sells in US dollars only, and its orders keep no other currency. */
const CURRENCY = "USD";

/** The prices of the units that count as evidence for a threshold, in cents. */
const nearbyPrices = (threshold: number) => {
  const { minimum, maximum } = nearbyShippingSamples([], threshold);
  return { minimum, maximum };
};

const thresholdsOf = (listing: RepricingRoundListing): readonly number[] =>
  listing.priceCurrencyCode === CURRENCY
    ? [
        ...new Set(
          listing.rules.flatMap((rule) => (rule.directive.guardrails ?? []).flatMap(shippingThresholdsWithOwnCosts)),
        ),
      ].sort((left, right) => left - right)
    : [];

const learnsCosts = (listing: RepricingRoundListing): boolean =>
  listing.rules.some((rule) =>
    rule.directive.guardrails?.some(
      (guard) => usesShippingThreshold(guard) && (guard as { costSource?: unknown }).costSource === "orders",
    ),
  );

/**
 * Adds the seller's TCGplayer orders to what their Chase Sets orders say about units that sell together. Only a rule
 * that names its own shipping costs learns from them, because what the seller paid to ship those orders is not known.
 * A listing gets only the units near its own thresholds, so its decision reads the same whatever else is priced with
 * it. A read that throws fails the round: an unread history never counts as one without orders.
 */
export async function readChannelUnitsSoldTogether(
  read: ChannelUnitsSoldTogetherReader,
  listings: readonly RepricingRoundListing[],
  input: Readonly<{ since: string; asOf: string }>,
): Promise<(listing: RepricingRoundListing, own: ShippingBaskets | null) => ShippingBaskets | null> {
  const wanted = new Map<string, Set<number>>();
  for (const listing of listings) {
    const thresholds = thresholdsOf(listing);
    if (thresholds.length === 0) continue;
    const all = wanted.get(listing.sellerAccountId) ?? new Set<number>();
    for (const threshold of thresholds) all.add(threshold);
    wanted.set(listing.sellerAccountId, all);
  }
  const sold = new Map<string, Samples>();
  for (const [accountId, thresholds] of wanted)
    sold.set(accountId, await read({ accountId, ...input, unitCents: [...thresholds].map(nearbyPrices) }));

  return (listing, own) => {
    const ranges = thresholdsOf(listing).map(nearbyPrices);
    const near = (sold.get(listing.sellerAccountId) ?? []).filter(({ unitCents }) =>
      ranges.some(({ minimum, maximum }) => unitCents >= minimum && unitCents <= maximum),
    );
    if (near.length === 0) return own;
    const samples = together([...(own?.samples ?? []), ...near]);
    const scope = { sellerAccountId: listing.sellerAccountId, currencyCode: CURRENCY };
    // The seller's observed shipping is read for the whole page. It belongs here only if a rule of this listing uses it.
    if (!own?.observations || !learnsCosts(listing))
      return { ...scope, samples, version: sha256([scope.sellerAccountId, CURRENCY, samples]) };
    const { observations, observedSamples } = own;
    const version = sha256([scope.sellerAccountId, CURRENCY, samples, observations, observedSamples]);
    return { ...scope, samples, observations, observedSamples, version };
  };
}

/** One sample for each pair of prices, in the order the Chase Sets orders are read in. */
function together(samples: Samples): Samples {
  const byPrices = new Map<string, Samples[number]>();
  for (const sample of samples) {
    const key = JSON.stringify([sample.unitCents, sample.remainingCents]);
    byPrices.set(key, { ...sample, units: sample.units + (byPrices.get(key)?.units ?? 0) });
  }
  return [...byPrices.values()].sort(
    (left, right) => left.unitCents - right.unitCents || left.remainingCents - right.remainingCents,
  );
}
