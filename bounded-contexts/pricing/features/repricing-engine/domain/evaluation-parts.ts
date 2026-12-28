import type { RepricingPolicyEvaluatedEvent } from "./fact";

type Evaluation = RepricingPolicyEvaluatedEvent["data"];

const jsonBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;

/**
 * One policy's evaluation as the payloads of the `pricing.repricing-policy.evaluated` events that record it, in the
 * order to append them in one append. An evaluation that fits in `maxBytes` is one payload, unchanged.
 *
 * Otherwise each listing is in exactly one payload, in the given order. Every payload counts only its own listings and
 * repeats the rest of the evaluation, including `goalInputs`, which describe the whole policy. Readers keep one row per
 * evaluation id, so the first payload keeps the id and each later one adds its number to it. A payload passes
 * `maxBytes` only when it holds a single listing that does so by itself, which the event store refuses.
 */
export function evaluationParts(evaluation: Evaluation, maxBytes: number): readonly Evaluation[] {
  if (jsonBytes(evaluation) <= maxBytes) return [evaluation];

  // No part has a longer id or larger counts than these.
  const available =
    maxBytes -
    jsonBytes({
      ...evaluation,
      evaluationId: `${evaluation.evaluationId}:${evaluation.listings.length}`,
      listings: [],
    });
  const parts: Evaluation["listings"][number][][] = [];
  let partBytes = Number.POSITIVE_INFINITY;
  for (const listing of evaluation.listings) {
    // Counted with the comma that separates it from the next one.
    const bytes = jsonBytes(listing) + 1;
    if (partBytes + bytes > available) {
      parts.push([]);
      partBytes = 0;
    }
    parts.at(-1)!.push(listing);
    partBytes += bytes;
  }
  return parts.map((listings, index) => {
    const changed = listings.filter(({ outcome }) => outcome === "changed").length;
    return {
      ...evaluation,
      evaluationId: index === 0 ? evaluation.evaluationId : `${evaluation.evaluationId}:${index + 1}`,
      listingsEvaluated: listings.length,
      listingsChanged: changed,
      listingsSkipped: listings.length - changed,
      listings,
    };
  });
}
