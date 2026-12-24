import { aggregateSellerAttentionQueue } from "@chase-sets/seller-attention-queue";
import { describe, expect, it, vi } from "vitest";
import { createChannelOrderAttentionSource, toChannelOrderAttentionItems } from "./seller-attention-source";

const context = { accountId: "acc_seller", now: "2026-12-23T12:00:00.000Z" };
const work = { readyCount: 12, blockedCount: 2, toShipCount: 3 };

describe("channel orders in the Seller Desk queue", () => {
  it("counts each kind of work once, in the order a seller finishes a day, and opens the shipping page", () => {
    const items = toChannelOrderAttentionItems(work, context);
    expect(items.map((item) => [item.summary.code, item.summary.params.count])).toEqual([
      ["channel-packages-to-ship", 3],
      ["channel-orders-ready", 12],
      ["channel-orders-blocked", 2],
    ]);
    expect(new Set(items.map((item) => item.id)).size).toBe(3);
    for (const item of items)
      expect(item).toMatchObject({
        source: "fulfillment-channel-orders",
        severity: "warning",
        deepLink: { surface: "shipment", href: "/account/sales/shipments" },
      });
  });

  it("says nothing about work there is none of", () => {
    expect(toChannelOrderAttentionItems({ readyCount: 0, blockedCount: 0, toShipCount: 0 }, context)).toEqual([]);
  });

  it("reads the asking seller's work, and is unavailable, never empty, when it cannot be told", async () => {
    let services: unknown;
    const read = vi.fn().mockResolvedValueOnce(work).mockResolvedValueOnce(null);
    const load = () => aggregateSellerAttentionQueue([createChannelOrderAttentionSource(() => services)], context);
    expect((await load()).sources[0]).toMatchObject({ status: "unavailable" });

    services = { channelFulfillment: { postage: { work: read } } };
    expect((await load()).items.map((item) => item.summary.code)).toEqual([
      "channel-packages-to-ship",
      "channel-orders-ready",
      "channel-orders-blocked",
    ]);
    expect(read).toHaveBeenCalledWith("acc_seller");
    expect((await load()).sources[0]).toMatchObject({ status: "unavailable", itemCount: 0 });
  });

  it("stops waiting for a read that hangs, so the rest of the queue is still shown", async () => {
    vi.useFakeTimers();
    try {
      const services = { channelFulfillment: { postage: { work: () => new Promise(() => {}) } } };
      const queue = aggregateSellerAttentionQueue([createChannelOrderAttentionSource(() => services)], context);
      await vi.advanceTimersByTimeAsync(5_000);
      expect((await queue).sources[0]).toMatchObject({ status: "unavailable" });
    } finally {
      vi.useRealTimers();
    }
  });
});
