import { describe, expect, it, vi } from "vitest";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { buildDiscoveryReferenceArtworkProjectionHandlers } from "./reference-artwork";

describe("Discovery's pictures of sets and games", () => {
  it("keeps what a page shows of each picture, and null for one that is not there", async () => {
    const db = { query: vi.fn(async () => ({ rows: [], rowCount: 1 })) };
    const handlers = buildDiscoveryReferenceArtworkProjectionHandlers(db as never);
    const logo = { url: "https://assets.test/logo.webp", width: 640, height: 231 };

    await handlers["catalog.reference-artwork.set"]!(
      buildTransportEvent("catalog.reference-artwork.set", {
        referenceRecordId: "ref_1",
        logo: { ...logo, sourceUrl: "https://images.scrydex.com/pokemon/sv8-logo/logo", sourceHash: "abc" },
        symbol: null,
      }),
    );

    expect(db.query).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("INSERT INTO discovery_reference_artwork"),
      ["ref_1", JSON.stringify(logo), null],
    );
  });
});
