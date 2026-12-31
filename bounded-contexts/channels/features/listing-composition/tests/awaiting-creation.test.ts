import { describe, expect, it } from "vitest";
import { composeWhileCreationWaits } from "../domain/awaiting-creation";
import { composeChannelListingPublication } from "../domain/compose";
import type { ChannelListingCompositionInput } from "../domain/contracts";
import { initialChannelListingAggregateState, type ChannelListingAggregateState } from "../domain/link";
import { listingInput } from "./test-support";

type Present = Extract<ChannelListingCompositionInput["listing"], { kind: "present" }>;
const input = listingInput();
const present = input.listing as Present;
const listing = (quantity: number): Present => ({
  ...present,
  offer: { ...present.offer, publishableQuantity: { kind: "resolved", value: quantity } },
});
const composed = (quantity: number) => composeChannelListingPublication({ ...input, listing: listing(quantity) });
const draft = (quantity: number) => {
  const result = composed(quantity);
  if (result.kind !== "publishable" || result.intent === "delist") throw new Error("not a draft");
  return result.draft;
};
const linked = { ...initialChannelListingAggregateState, exists: true, externalListingId: "live-listing" };
const sent = (quantity: number, pushed: number | null = null): ChannelListingAggregateState => ({
  ...linked,
  lastDesiredStateSequence: 2,
  lastDesiredStateHash: "a".repeat(64),
  lastDesiredIntent: "update",
  lastPushedQuantity: pushed,
  desiredStates: [
    {
      sequence: 2,
      listingRevision: 7,
      desiredStateHash: "a".repeat(64),
      intent: "update",
      payload: {
        connectionId: "connection-synthetic",
        channelListingId: "channel-listing",
        listingId: "listing-synthetic",
        listingRevision: 7,
        desiredStateSequence: 2,
        desiredStateHash: "a".repeat(64),
        intent: "update",
        draft: { ...draft(9), title: "As sent", quantity },
      },
    },
  ],
});

describe("what a listing may be sent while its creation waits", () => {
  it("sends nothing for a listing no channel has", () => {
    expect(composeWhileCreationWaits(initialChannelListingAggregateState, listing(3), composed(3), null)).toBeNull();
  });

  it("only lowers the quantity of what was sent last", () => {
    expect(composeWhileCreationWaits(sent(5), listing(4), composed(4), null)).toMatchObject({
      intent: "update",
      draft: { title: "As sent", quantity: 4 },
    });
    expect(composeWhileCreationWaits(sent(5), listing(5), composed(5), null)).toBeNull();
    expect(composeWhileCreationWaits(sent(5), listing(6), composed(6), null)).toBeNull();
    // The change to five may never have arrived.
    expect(composeWhileCreationWaits(sent(5, 8), listing(6), composed(6), null)).toMatchObject({
      draft: { quantity: 6 },
    });
  });

  it("starts from what the channel shows when nothing was sent yet", () => {
    const shown = { quantity: 5, price: { amountMinor: 1_111, currency: "USD" } };
    expect(composeWhileCreationWaits(linked, listing(4), composed(4), shown)).toMatchObject({
      draft: { quantity: 4, price: { amountMinor: 1_111 } },
    });
    expect(composeWhileCreationWaits(linked, listing(5), composed(5), shown)).toBeNull();
    expect(composeWhileCreationWaits(linked, listing(5), composed(5), null)).toMatchObject({ draft: draft(5) });
  });

  it("ends a listing for its stock, and never for a category that may not be written down", () => {
    const delist = (delistReasons: readonly ("category-unmapped" | "sold-out")[]) =>
      ({
        kind: "publishable",
        intent: "delist",
        delist: {
          channelListingId: "channel-listing",
          listingRevision: 7,
          lastPublishedPrice: { amountMinor: 1_111, currency: "USD" },
          lastPublishedQuantity: 5,
          delistReasons,
        },
        desiredStateHash: "b".repeat(64),
      }) as const;
    const soldOut = delist(["sold-out", "category-unmapped"]);
    expect(composeWhileCreationWaits(sent(5), listing(0), soldOut, null)).toBe(soldOut);
    expect(composeWhileCreationWaits(sent(5), listing(5), delist(["category-unmapped"]), null)).toBeNull();
    expect(composeWhileCreationWaits(sent(5), listing(2), delist(["category-unmapped"]), null)).toMatchObject({
      intent: "update",
      draft: { quantity: 2 },
    });
  });
});
