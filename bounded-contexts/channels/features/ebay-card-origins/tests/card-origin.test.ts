import { describe, expect, it } from "vitest";
import type { LegacyCensus } from "../../ebay-connection/domain/legacy-listings";
import type { EbayOffer } from "../../ebay-connection/domain/listing-matches";
import { readOriginListings } from "../domain/card-origin";

const offer = (listingId: string, change: Partial<EbayOffer> = {}) =>
  ({ listingId, offerId: "offer-" + listingId, variation: "", quantity: 1, supported: true, ...change }) as EbayOffer;
const search = (...listings: [listingId: string, ...quantities: (number | null)[]][]): LegacyCensus => ({
  status: "complete",
  listings: listings.map(([listingId, ...quantities]) => ({
    listingId,
    items: quantities.map((quantity) => ({ quantity })),
  })) as never,
});

describe("what a listing check says about the listings cards were added from", () => {
  it("counts a listing as for sale only with something left", () => {
    expect(
      readOriginListings(
        [
          offer("live"),
          offer("ended", { ended: true }),
          offer("none-left", { quantity: 0 }),
          offer("sold-out", { quantity: null, blockers: ["sold-out"] }),
        ],
        search(["searched", 1], ["searched-none-left", 0]),
        [],
      ),
    ).toEqual({ live: ["live", "searched"], unclear: [] });
  });

  it("decides nothing about a listing eBay was unclear about", () => {
    expect(
      readOriginListings(
        [offer("no-quantity", { quantity: null }), offer("inactive", { blockers: ["inactive"] })],
        search(["searched-no-quantity", null], ["asked-to-move", 1]),
        ["asked-to-move", "asked-and-unseen"],
      ),
    ).toEqual({
      live: ["asked-to-move"],
      unclear: ["asked-and-unseen", "no-quantity", "inactive", "searched-no-quantity"],
    });
  });

  it("believes the offers over a search that is behind, and any live offer of a listing", () => {
    expect(
      readOriginListings(
        [
          offer("sold", { quantity: 0 }),
          offer("variations", { variation: "a", quantity: 0 }),
          offer("variations", { variation: "b", quantity: 2 }),
          offer("variations", { variation: "c", quantity: null }),
        ],
        search(["sold", 1], ["variations", 1]),
        [],
      ),
    ).toEqual({ live: ["variations"], unclear: [] });
  });

  it.each(["needs-access", "unreadable", "deferred"] as const)("says nothing when the search is %s", (status) => {
    expect(readOriginListings([offer("live")], { status }, [])).toBeNull();
  });
});
