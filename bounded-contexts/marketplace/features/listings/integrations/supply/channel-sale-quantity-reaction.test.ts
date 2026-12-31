import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { BcContextManifest } from "@chase-sets/bounded-context-module";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { buildChannelSaleQuantityReactionHandlers } from "./channel-sale-quantity-reaction";

const manifest = JSON.parse(
  readFileSync(new URL("../../../../context.json", import.meta.url), "utf8"),
) as BcContextManifest;
const channelSale = { saleId: "inventory.external-channel-sale-v1-1", listingId: "lst_1" };

function setup({ applied = true } = {}) {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) =>
      void calls.push([name, ...args]);
  const query = vi.fn(async () => ({ rows: [{ applied }], rowCount: 1 }));
  const handlers = buildChannelSaleQuantityReactionHandlers({ query } as unknown as PgQueryable, {
    sellListingQuantity: record("sell"),
    reconcileInventoryCapacity: record("reconcile") as never,
  });
  const event = (data: Record<string, unknown>) =>
    buildTransportEvent("inventory.item.adjusted", { itemId: "inv_1", ...data }, { id: "evt_1", streamId: "stream-1" });
  const apply = async (data: Record<string, unknown>) => handlers["inventory.item.adjusted"]!(event(data));
  return { handlers, query, calls, apply, event };
}

describe("channel sale quantity reaction", () => {
  it("uses up the units a channel sold, then checks the item's other Listings", async () => {
    const { apply, calls } = setup();
    const soldAt = "2026-12-30T10:00:00.000Z";
    await apply({ quantityDelta: -2, channelSale: { ...channelSale, soldAt } });
    expect(calls).toEqual([
      ["sell", { listingId: "lst_1", orderId: channelSale.saleId, units: 2, soldAt }],
      ["reconcile", "inv_1"],
    ]);
  });

  it("takes the time stock left for a sale without a time of its own", async () => {
    const { apply, calls, event } = setup();
    await apply({ quantityDelta: -1, channelSale });
    expect(calls[0]).toEqual([
      "sell",
      { listingId: "lst_1", orderId: channelSale.saleId, units: 1, soldAt: event({}).timing.recordedAt },
    ]);
  });

  it.each([
    ["a sale that names no Listing", { quantityDelta: -2, reasonCode: "sold-external-channel" }],
    ["the seller's own change", { quantityDelta: -2, reasonCode: "correction" }],
    ["added stock", { quantityDelta: 2, channelSale }],
  ])("leaves the quantity alone for %s", async (_what, change) => {
    const { apply, calls, query } = setup();
    await apply(change);
    expect(calls).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("waits for the stock the sale took before changing a Listing", async () => {
    const { apply, calls } = setup({ applied: false });
    await expect(apply({ quantityDelta: -1, channelSale })).rejects.toMatchObject({
      message: "inventory.item.adjusted evt_1 waits: the stock of inv_1 is not projected yet.",
    });
    expect(calls).toEqual([]);
  });

  it("reads stock changes under a checkpoint of its own", () => {
    const named = (manifest.eventReactions ?? []).filter(
      ({ reactionName }) => reactionName === "marketplace-channel-sale-quantity-reaction",
    );
    expect(named.map(({ sourceContextName, eventTypes }) => [sourceContextName, eventTypes])).toEqual([
      ["inventory", Object.keys(setup().handlers)],
    ]);
  });
});
