import { describe, expect, it } from "vitest";
import type { SkuName } from "../../tcgplayer-orders/read-model/orders-to-check";
import { describeUnlinkedLine } from "../domain/unlinked-line";

const umbreon: SkuName = {
  title: "Umbreon",
  setName: "Neo Discovery",
  number: "13/75",
  condition: "Near Mint Unlimited Holofoil",
  ownTitle: null,
  inventoryItemId: null,
};

describe("an order line that is not linked to stock", () => {
  it("is named and graded by the seller's own TCGplayer listing", () => {
    expect(describeUnlinkedLine(umbreon)).toEqual({
      itemTitle: "Umbreon · Neo Discovery · 13/75",
      listing: { condition: "Near Mint Unlimited Holofoil", singleCard: true },
    });
    expect(describeUnlinkedLine({ ...umbreon, setName: null, number: null, condition: null })).toEqual({
      itemTitle: "Umbreon",
      listing: { condition: null, singleCard: false },
    });
  });

  it.each([
    ["a sealed product", { condition: "Unopened", number: null }],
    ["an item without a card number", { number: null }],
    ["an item the seller named, which may be a graded slab", { ownTitle: "PSA 9 Umbreon" }],
    ["an oversized card", { title: "Umbreon (Oversized)" }],
    ["a card from a jumbo set", { setName: "Jumbo Cards" }],
  ])("has no known size when it is %s", (_, change) => {
    expect(describeUnlinkedLine({ ...umbreon, ...change }).listing.singleCard).toBe(false);
  });
});
