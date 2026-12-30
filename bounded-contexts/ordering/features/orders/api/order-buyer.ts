import type { EventStore } from "@chase-sets/event-core/event-store";
import { createTransientProjectionError } from "@chase-sets/event-core/projector";

/**
 * The buyer of an order, from the order's own first event. That event is stored before anything can happen to the
 * order, so unlike the order page it can never be behind a cancellation or a refund: null means there is no such
 * order or it names no buyer. A store that can't be read is a transient failure, so a projection asks again.
 */
export async function readOrderBuyer(events: Pick<EventStore, "readStream">, orderId: string): Promise<string | null> {
  const [created] = await events
    .readStream({ streamId: `ordering.order-${orderId}`, limit: 1 })
    .catch((cause: unknown) => {
      throw createTransientProjectionError(`Order '${orderId}' could not be read.`, { cause });
    });
  if (created?.eventType !== "ordering.order.created") return null;
  const { buyerAccountId } = created.payload as Readonly<{ buyerAccountId?: unknown }>;
  return typeof buyerAccountId === "string" && buyerAccountId ? buyerAccountId : null;
}
