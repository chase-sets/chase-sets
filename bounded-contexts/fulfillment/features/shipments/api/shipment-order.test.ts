import { describe, expect, it, vi } from "vitest";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { readShipmentOrderId } from "./shipment-order";

const store = (...stored: readonly object[]) => {
  const readStream = vi.fn(async () => stored);
  return { readStream } as unknown as Pick<EventStore, "readStream"> & { readStream: typeof readStream };
};

describe("readShipmentOrderId", () => {
  it("reads only the first event of the shipment's own stream", async () => {
    const events = store({ eventType: "fulfillment.shipment.created", payload: { orderId: "ord_7" } });
    await expect(readShipmentOrderId(events, "shp_1")).resolves.toBe("ord_7");
    expect(events.readStream.mock.calls).toEqual([[{ streamId: "fulfillment.shipment-shp_1", limit: 1 }]]);
  });

  it.each([
    ["no such shipment", []],
    ["another first event", [{ eventType: "fulfillment.shipment.other", payload: { orderId: "ord_7" } }]],
    ["no value", [{ eventType: "fulfillment.shipment.created", payload: {} }]],
    ["an empty value", [{ eventType: "fulfillment.shipment.created", payload: { orderId: "" } }]],
  ])("answers null for %s", async (_name, stored) => {
    await expect(readShipmentOrderId(store(...stored), "shp_1")).resolves.toBeNull();
  });

  it("fails as transient when the store can't be read", async () => {
    const cause = new Error("connection refused");
    const error = await readShipmentOrderId({ readStream: () => Promise.reject(cause) }, "shp_1").catch(
      (caught) => caught,
    );
    expect(isTransientProjectionError(error)).toBe(true);
    expect(error).toMatchObject({ message: expect.stringContaining("could not be read"), cause });
  });
});
