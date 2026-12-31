import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { BcContextManifest } from "@chase-sets/bounded-context-module";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  buildChannelSaleQuantityReactionHandlers,
  channelSaleQuantityReaction,
} from "./channel-sale-quantity-reaction";

const manifest = JSON.parse(
  readFileSync(new URL("../../../../context.json", import.meta.url), "utf8"),
) as BcContextManifest;
const channelSale = { saleId: "inventory.external-channel-sale-v1-1", listingId: "lst_1" };

const cancelled = {
  saleId: channelSale.saleId,
  listingId: "lst_1",
  inventoryItemId: "inv_1",
  stockChange: { eventId: "evt_sold", globalPosition: "40" },
};

function setup({ applied = true, blockedFrom }: { applied?: boolean; blockedFrom?: string } = {}) {
  const calls: unknown[][] = [];
  const record =
    (name: string) =>
    async (...args: unknown[]) =>
      void calls.push([name, ...args]);
  const query = vi.fn(async (sql: string, _values: unknown[]) => {
    const blocked = sql.includes("deferred_event_count");
    const row = {
      projection_key: "",
      stream_id: "",
      first_blocked_global_position: blockedFrom,
      first_blocked_stream_version: 1,
      last_seen_global_position: blockedFrom,
      deferred_event_count: 1,
      state: "blocked",
    };
    return blocked ? { rows: blockedFrom ? [row] : [] } : { rows: [{ applied }], rowCount: 1 };
  });
  const handlers = buildChannelSaleQuantityReactionHandlers({ query } as unknown as PgQueryable, {
    sellListingQuantity: record("sell"),
    returnListingQuantity: record("return"),
    reconcileInventoryCapacity: record("reconcile") as never,
  });
  const event = (data: Record<string, unknown>) =>
    buildTransportEvent("inventory.item.adjusted", { itemId: "inv_1", ...data }, { id: "evt_1", streamId: "stream-1" });
  const apply = async (data: Record<string, unknown>) => handlers["inventory.item.adjusted"]!(event(data));
  const cancel = async () =>
    handlers["inventory.external-channel-sale.cancelled"]!(
      buildTransportEvent("inventory.external-channel-sale.cancelled", cancelled, {
        id: "evt_2",
        streamId: "stream-2",
      }),
    );
  return { handlers, query, calls, apply, cancel, event };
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

  it("gives a cancelled sale's units back, unless the seller has set the quantity since", async () => {
    const { cancel, calls } = setup({ blockedFrom: "41" });
    await cancel();
    expect(calls).toEqual([
      ["return", { listingId: "lst_1", orderId: channelSale.saleId, unlessSetSince: true }],
      ["reconcile", "inv_1"],
    ]);
  });

  it("blocks a cancellation alone while the sale before it is blocked, instead of holding every seller's", async () => {
    const { cancel, calls, query } = setup({ blockedFrom: "40" });
    const refused = await cancel().then(
      () => null,
      (error: unknown) => error,
    );
    expect(refused).toMatchObject({ message: expect.stringContaining("inventory.item-inv_1 is blocked") });
    expect(isTransientProjectionError(refused)).toBe(false);
    expect(query.mock.calls[0]![1]).toEqual([
      "marketplace-channel-sale-quantity-reaction:inventory:v2",
      "inventory.item-inv_1",
    ]);
    expect(calls).toEqual([]);
  });

  it("waits with a cancellation while the item's stock is rebuilt", async () => {
    const { cancel, calls } = setup({ applied: false });
    const waits = await cancel().then(
      () => null,
      (error: unknown) => error,
    );
    expect(isTransientProjectionError(waits)).toBe(true);
    expect(calls).toEqual([]);
  });

  it("reads stock changes and cancellations under a checkpoint of its own", () => {
    const named = (manifest.eventReactions ?? []).filter(
      ({ reactionName }) => reactionName === channelSaleQuantityReaction.projectionName,
    );
    expect(
      named.map(({ sourceContextName, subscriptionVersion, eventTypes }) => ({
        sourceContextName,
        subscriptionVersion,
        eventTypes,
      })),
    ).toEqual([
      {
        sourceContextName: channelSaleQuantityReaction.sourceContextName,
        subscriptionVersion: channelSaleQuantityReaction.subscriptionVersion,
        eventTypes: Object.keys(setup().handlers),
      },
    ]);
  });
});
