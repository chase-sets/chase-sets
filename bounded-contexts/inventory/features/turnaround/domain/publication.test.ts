import { describe, expect, it } from "vitest";
import type { TurnaroundListingStateFact } from "./facts";
import { firstPublicationAtOrAfter } from "./publication";

function state(listingId: string, version: number, active: boolean, at: string): TurnaroundListingStateFact {
  return {
    eventId: `${listingId}-${version}`,
    listingId,
    streamVersion: version,
    state: active ? "active" : "inactive",
    at,
  };
}

describe("first publication at or after receipt", () => {
  it("is the receipt time when a listing of the item is already active", () => {
    expect(firstPublicationAtOrAfter([state("lst_1", 2, true, "2026-01-01T00:00:00Z")], "2026-01-05T00:00:00Z")).toBe(
      "2026-01-05T00:00:00Z",
    );
  });

  it("is the next activation when the item had no active listing at receipt", () => {
    const facts = [
      state("lst_1", 2, true, "2026-01-01T00:00:00Z"),
      state("lst_1", 3, false, "2026-01-02T00:00:00Z"),
      state("lst_1", 4, true, "2026-01-08T00:00:00Z"),
    ];
    expect(firstPublicationAtOrAfter(facts, "2026-01-05T00:00:00Z")).toBe("2026-01-08T00:00:00Z");
    expect(firstPublicationAtOrAfter([...facts].reverse(), "2026-01-05T00:00:00Z")).toBe("2026-01-08T00:00:00Z");
  });

  it("stays unknown rather than borrowing a withdrawn publication", () => {
    const facts = [state("lst_1", 2, true, "2026-01-01T00:00:00Z"), state("lst_1", 3, false, "2026-01-02T00:00:00Z")];
    expect(firstPublicationAtOrAfter(facts, "2026-01-05T00:00:00Z")).toBeNull();
    expect(firstPublicationAtOrAfter([], "2026-01-05T00:00:00Z")).toBeNull();
  });

  it("counts any of the item's listings", () => {
    const facts = [
      state("lst_1", 2, true, "2026-01-01T00:00:00Z"),
      state("lst_2", 2, true, "2026-01-03T00:00:00Z"),
      state("lst_1", 3, false, "2026-01-04T00:00:00Z"),
    ];
    expect(firstPublicationAtOrAfter(facts, "2026-01-05T00:00:00Z")).toBe("2026-01-05T00:00:00Z");
  });
});
