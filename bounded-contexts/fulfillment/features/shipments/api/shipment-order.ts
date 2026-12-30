import type { EventStore } from "@chase-sets/event-core/event-store";
import { createTransientProjectionError } from "@chase-sets/event-core/projector";

/**
 * The order a shipment belongs to, from the shipment's own first event, which is stored before the shipment can be
 * dispatched: null means there is no such shipment or it names no order. A store that can't be read is a transient
 * failure, so a projection asks again.
 */
export async function readShipmentOrderId(
  events: Pick<EventStore, "readStream">,
  shipmentId: string,
): Promise<string | null> {
  const [created] = await events
    .readStream({ streamId: `fulfillment.shipment-${shipmentId}`, limit: 1 })
    .catch((cause: unknown) => {
      throw createTransientProjectionError(`Shipment '${shipmentId}' could not be read.`, { cause });
    });
  if (created?.eventType !== "fulfillment.shipment.created") return null;
  const { orderId } = created.payload as Readonly<{ orderId?: unknown }>;
  return typeof orderId === "string" && orderId ? orderId : null;
}
