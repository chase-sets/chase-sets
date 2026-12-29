import { describe, expect, it, vi } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import type { JsonObject } from "@chase-sets/primitives/json";
import { InventoryDomainError } from "../../../support/runtime-support/common";
import { InventoryStockChangePending } from "../../inventory-items/api/stock-reservations";
import { buildOrderDispatchWorkflowHandlers } from "./order-dispatch-workflow";

const dispatchedAt = "2026-12-20T12:00:00.000Z";
const routing = { shipmentId: "shp_1", orderId: "ord_1", buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" };

function shipmentEvent(type: string, payload: JsonObject, streamVersion: number): TransportEvent {
  return buildTransportEvent(type, payload, {
    id: `evt_${streamVersion}`,
    streamId: "fulfillment.shipment-shp_1",
    streamVersion,
    globalPosition: String(streamVersion),
    tenantId: "tnt_shared",
    audit: { performedByUserId: "usr_buyer", forAccountId: "acc_buyer" },
    trace: { traceId: "trace_1" },
    timing: { occurredAt: dispatchedAt, recordedAt: dispatchedAt },
  });
}

function setup(consume: () => Promise<unknown> = async () => undefined) {
  const commandHandler = vi.fn(consume);
  const query = vi.fn(async () => ({ rows: [{ stream_id: "inventory.hold-hld_1" }] }));
  const handlers = buildOrderDispatchWorkflowHandlers({
    db: { query },
    holds: { commandHandler, getHoldState: vi.fn(async () => ({ status: "active", purpose: "order" })) },
  } as unknown as Parameters<typeof buildOrderDispatchWorkflowHandlers>[0]);
  const handle = async (event: TransportEvent, history: readonly TransportEvent[] | null = [created, event]) =>
    handlers[event.type]!(event, history ? { readSourceStreamHistory: async () => history } : undefined);
  return { commandHandler, query, handle };
}
const created = shipmentEvent("fulfillment.shipment.created", routing, 1);
const dispatch = shipmentEvent("fulfillment.shipment.dispatched", { ...routing, dispatchedAt }, 5);

describe("order dispatch workflow", () => {
  it.each([
    ["dispatched", "dispatchedAt"],
    ["delivered", "deliveredAt"],
    ["returned", "returnedAt"],
  ])("consumes the hold for the seller when the shipment is %s", async (fact, time) => {
    const { commandHandler, query, handle } = setup();
    await handle(shipmentEvent(`fulfillment.shipment.${fact}`, { shipmentId: "shp_1", [time]: dispatchedAt }, 5));
    expect(query).toHaveBeenCalledWith(expect.any(String), ["tnt_shared", "ord_1"]);
    expect(commandHandler).toHaveBeenCalledExactlyOnceWith({
      streamId: "inventory.hold-hld_1",
      command: { type: "ConsumeInventoryHold", consumedAt: dispatchedAt, consumptionReason: "Order shipped" },
      context: expect.objectContaining({
        tenantId: "tnt_shared",
        audit: { performedByUserId: "usr_buyer", forAccountId: "acc_seller" },
      }),
    });
  });

  it.each([
    ["another writer was first", Object.assign(new Error("conflict"), { code: "concurrency_conflict" })],
    ["a stock change is still settling", new InventoryStockChangePending(["inventory.item-inv_1"])],
  ])("tries again when %s", async (_name, cause) => {
    const failure = await setup(async () => Promise.reject(cause))
      .handle(dispatch)
      .catch((error: unknown) => error);
    expect(isTransientProjectionError(failure)).toBe(true);
    expect(failure).toHaveProperty("cause", cause);
  });

  it("stops the shipment on any other refusal", async () => {
    const refusal = new InventoryDomainError("Inventory hold history is unavailable; reconciliation is required.");
    await expect(setup(async () => Promise.reject(refusal)).handle(dispatch)).rejects.toBe(refusal);
  });

  it("stores a carrier's time in the form stock history can read, and refuses one that is no time", async () => {
    const { commandHandler, handle } = setup();
    const at = (time: string) =>
      shipmentEvent("fulfillment.shipment.dispatched", { ...routing, dispatchedAt: time }, 5);
    await expect(handle(at("yesterday"))).rejects.toThrow(RangeError);
    expect(commandHandler).not.toHaveBeenCalled();
    await handle(at("Sun, 20 Dec 2026 12:00:00 GMT"));
    expect(commandHandler).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ command: expect.objectContaining({ consumedAt: dispatchedAt }) }),
    );
  });

  it("refuses a shipment whose creation is missing or names no order", async () => {
    const { commandHandler, handle } = setup();
    for (const history of [
      null,
      [dispatch],
      [shipmentEvent("fulfillment.shipment.created", { shipmentId: "shp_1" }, 1), dispatch],
    ]) {
      await expect(handle(dispatch, history)).rejects.toThrow("left without a known order");
    }
    expect(commandHandler).not.toHaveBeenCalled();
  });
});
