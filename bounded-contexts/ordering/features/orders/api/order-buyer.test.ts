import { describe, expect, it, vi } from "vitest";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { readOrderBuyer } from "./order-buyer";

const store = (...stored: readonly object[]) => {
  const readStream = vi.fn(async () => stored);
  return { readStream } as unknown as Pick<EventStore, "readStream"> & { readStream: typeof readStream };
};

describe("readOrderBuyer", () => {
  it("reads only the first event of the order's own stream", async () => {
    const events = store({ eventType: "ordering.order.created", payload: { buyerAccountId: "acc_buyer" } });
    await expect(readOrderBuyer(events, "ord_1")).resolves.toBe("acc_buyer");
    expect(events.readStream.mock.calls).toEqual([[{ streamId: "ordering.order-ord_1", limit: 1 }]]);
  });

  it.each([
    ["no such order", []],
    ["another first event", [{ eventType: "ordering.order.other", payload: { buyerAccountId: "acc_buyer" } }]],
    ["no value", [{ eventType: "ordering.order.created", payload: {} }]],
    ["an empty value", [{ eventType: "ordering.order.created", payload: { buyerAccountId: "" } }]],
  ])("answers null for %s", async (_name, stored) => {
    await expect(readOrderBuyer(store(...stored), "ord_1")).resolves.toBeNull();
  });

  it("fails as transient when the store can't be read", async () => {
    const cause = new Error("connection refused");
    const error = await readOrderBuyer({ readStream: () => Promise.reject(cause) }, "ord_1").catch((caught) => caught);
    expect(isTransientProjectionError(error)).toBe(true);
    expect(error).toMatchObject({ message: expect.stringContaining("could not be read"), cause });
  });
});
