import { describe, expect, it } from "vitest";
import { evaluationParts } from "./evaluation-parts";
import type { RepricingPolicyEvaluatedEvent, RepricingPolicyListingTrace } from "./fact";

type Evaluation = RepricingPolicyEvaluatedEvent["data"];

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

function listing(index: number, flag = ""): RepricingPolicyListingTrace {
  return {
    listingId: `lst_${index}`,
    currentPriceAmount: "8.00",
    targetPriceAmount: "9.00",
    ruleIndex: 0,
    anchor: null,
    exhaustedAnchors: [],
    clamps: { floor: false, ceiling: false, maxMove: false },
    flags: flag ? [flag] : [],
    outcome: index % 3 === 0 ? "skipped" : "changed",
    skipReason: index % 3 === 0 ? "budget-exhausted" : null,
  } as RepricingPolicyListingTrace;
}

function evaluation(listings: readonly RepricingPolicyListingTrace[]): Evaluation {
  const changed = listings.filter(({ outcome }) => outcome === "changed").length;
  return {
    schemaVersion: 1,
    evaluationId: "evt_1:rpp_1:1",
    policyId: "rpp_1",
    policyRevision: "2026-07-17T11:00:00.000Z",
    sellerAccountId: "acc_1",
    catalogItemId: "cat_1",
    productId: "cat_1::",
    trigger: {
      kind: "daily-drift-sweep",
      eventId: "evt_1",
      signalVersion: "1",
      occurredAt: "2026-07-17T12:00:00.000Z",
    },
    listingsEvaluated: listings.length,
    listingsChanged: changed,
    listingsSkipped: listings.length - changed,
    listings,
    goalInputs: { curveVersion: 3, economicsResolved: listings.length, economicsUnavailable: 0 },
    spiralBreaker: { tripped: false, frozenUntil: "2026-07-17T14:00:00.000Z" },
    signalToEvaluationLatencyMs: 5,
    evaluatedAt: "2026-07-17T12:00:01.000Z",
  };
}

const many = (count: number, flag?: string) => Array.from({ length: count }, (_, index) => listing(index, flag));

describe("evaluationParts", () => {
  it("leaves an evaluation that fits as it is, up to the last byte", () => {
    const whole = evaluation(many(20));
    expect(evaluationParts(whole, bytes(whole))).toEqual([whole]);
    expect(evaluationParts(whole, bytes(whole))[0]).toBe(whole);
    expect(evaluationParts(whole, bytes(whole) - 1)).toHaveLength(2);
  });

  it.each([
    ["ASCII", undefined],
    ["multi-byte", "é€"],
  ])("puts every listing in one part within the limit (%s)", (_, flag) => {
    const whole = evaluation(many(120, flag));
    for (const limit of [1_500, 2_048, 4_096, 10_000]) {
      const parts = evaluationParts(whole, limit);
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts) {
        expect(bytes(part)).toBeLessThanOrEqual(limit);
        expect(part.listingsEvaluated).toBe(part.listings.length);
        expect(part.listingsChanged).toBe(part.listings.filter(({ outcome }) => outcome === "changed").length);
        expect(part.listingsSkipped).toBe(part.listingsEvaluated - part.listingsChanged);
      }
      expect(parts.flatMap(({ listings }) => listings)).toEqual(whole.listings);
    }
  });

  it("keeps the evaluation's id on the first part and gives every other part its own", () => {
    const ids = evaluationParts(evaluation(many(40)), 4_096).map(({ evaluationId }) => evaluationId);
    expect(ids.slice(0, 3)).toEqual(["evt_1:rpp_1:1", "evt_1:rpp_1:1:2", "evt_1:rpp_1:1:3"]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("repeats everything but the id, the counts and the listings", () => {
    const whole = evaluation(many(40));
    for (const part of evaluationParts(whole, 4_096)) {
      const { evaluationId, listingsEvaluated, listingsChanged, listingsSkipped, listings } = whole;
      expect({ ...part, evaluationId, listingsEvaluated, listingsChanged, listingsSkipped, listings }).toEqual(whole);
    }
  });

  it("gives a listing too large by itself a part of its own", () => {
    const huge = listing(1, "x".repeat(5_000));
    const parts = evaluationParts(evaluation([listing(0), huge, listing(2)]), 4_096);
    expect(parts.map(({ listings }) => listings.map(({ listingId }) => listingId))).toEqual([
      ["lst_0"],
      ["lst_1"],
      ["lst_2"],
    ]);
  });
});
