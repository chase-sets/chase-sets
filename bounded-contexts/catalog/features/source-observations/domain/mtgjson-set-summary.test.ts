import { describe, expect, it } from "vitest";
import { MTGJSON_SET_SUMMARY_FIELDS, summarizeMtgjsonSet, trimLegacyMtgjsonSourcePayload } from "./mtgjson-set-summary";

describe("MTGJSON set summary", () => {
  it("keeps only the allowlisted identity fields that are present", () => {
    expect(
      summarizeMtgjsonSet({ code: "TSP", name: "Time Spiral", mcmId: 1, cards: [{}], booster: {}, tokens: [] }),
    ).toEqual({ code: "TSP", name: "Time Spiral", mcmId: 1 });
    expect(MTGJSON_SET_SUMMARY_FIELDS).not.toContain("cards");
  });

  it("trims a legacy MTGJSON payload's set and keeps its other fields", () => {
    const card = { uuid: "card-1" };
    expect(
      trimLegacyMtgjsonSourcePayload("mtgjson", {
        set: { code: "TSP", cards: [card], sealedProduct: [] },
        card,
        sourceUrl: "https://mtgjson.com/api/v5/TSP.json",
      }),
    ).toEqual({ set: { code: "TSP" }, card, sourceUrl: "https://mtgjson.com/api/v5/TSP.json" });
  });

  it("returns the same payload when there is nothing to trim", () => {
    const summarized = { set: { code: "TSP", name: "Time Spiral" }, card: { uuid: "card-1" } };
    const otherProvider = { set: { id: "base1", cards: [{ id: "base1-43" }] } };
    expect(trimLegacyMtgjsonSourcePayload("mtgjson", summarized)).toBe(summarized);
    expect(trimLegacyMtgjsonSourcePayload("tcgdex", otherProvider)).toBe(otherProvider);
    expect(trimLegacyMtgjsonSourcePayload("mtgjson", null)).toBeNull();
    expect(trimLegacyMtgjsonSourcePayload("mtgjson", [1, 2])).toEqual([1, 2]);
    const noSet = { card: { uuid: "card-1" } };
    expect(trimLegacyMtgjsonSourcePayload("mtgjson", noSet)).toBe(noSet);
  });
});
