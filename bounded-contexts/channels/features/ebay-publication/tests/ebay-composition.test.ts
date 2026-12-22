import { describe, expect, it } from "vitest";
import { createChannelCompositionProfileRegistry } from "../../listing-composition/domain/canonical";
import { composeChannelListingPublication } from "../../listing-composition/domain/compose";
import type { ChannelListingCompositionInput } from "../../listing-composition/domain/contracts";
import { listingInput, publishedLink } from "../../listing-composition/tests/test-support";
import { ebayCompositionProfiles } from "../domain/profile";

const profile = createChannelCompositionProfileRegistry(ebayCompositionProfiles).get({
  providerKey: "ebay",
  environment: "production",
})!;
/** A listing the seller already had on eBay, before anything was sent to it. */
const existing = { lastPushedPriceAmountMinor: null, lastPushedPriceCurrency: null, lastPushedQuantity: null };

function compose(quantity: number, link = publishedLink(existing), listingStatus: "active" | "withdrawn" = "active") {
  const input = listingInput();
  const listing = input.listing as Extract<ChannelListingCompositionInput["listing"], { kind: "present" }>;
  return composeChannelListingPublication({
    ...input,
    connection: {
      ...input.connection,
      providerKey: "ebay",
      environment: "production",
      publicationScopeState: { kind: "current" },
    },
    listing: {
      ...listing,
      listingStatus,
      offer: { ...listing.offer, publishableQuantity: { kind: "resolved", value: quantity } },
    },
    // Chase Sets needs neither eBay's product nor a condition mapping to change a price or quantity.
    providerProductReference: { kind: "unlinked" },
    providerCatalogItemReference: { kind: "unlinked" },
    mappings: [],
    link: { kind: "existing", state: link },
    profile: { kind: "registered", profile },
  });
}

describe("what Chase Sets sends to an eBay listing", () => {
  it("updates price and quantity without needing a mapping", () => {
    expect(compose(3)).toMatchObject({
      kind: "publishable",
      intent: "update",
      draft: { quantity: 3, price: { amountMinor: 2000, currency: "USD" } },
    });
  });

  it("stops selling a listing whose stock sold somewhere else, even one it never changed before", () => {
    expect(compose(0)).toMatchObject({
      kind: "publishable",
      intent: "delist",
      delist: { delistReasons: ["sold-out"] },
    });
  });

  it("leaves the seller's own listing up when it was only withdrawn in Chase Sets", () => {
    expect(compose(3, publishedLink(existing), "withdrawn")).toMatchObject({
      kind: "blocked",
      reasons: ["listing-not-active"],
    });
    // Once Chase Sets has changed it, withdrawing it here withdraws it there.
    expect(compose(3, publishedLink(), "withdrawn")).toMatchObject({ kind: "publishable", intent: "delist" });
  });
});
