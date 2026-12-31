import {
  createTransientProjectionError,
  defineProjectorHandlers,
  type ProjectorHandlerContext,
  type ProjectorHandlerMap,
} from "@chase-sets/event-core/projector";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { withInventoryMutationTargetAccount } from "../../../support/runtime-support/mutation-attempt";
import { InventoryStockChangePending } from "../../inventory-items/api/stock-reservations";
import { inventoryHoldIdFromStreamId } from "./cleanup-authority";
import type { InventoryHoldServices } from "./runtime";

type ShipmentFacts = Pick<
  ChaseSetsEventPayloads,
  "fulfillment.shipment.created" | "fulfillment.shipment.dispatched" | "fulfillment.shipment.delivered"
> &
  Readonly<{ "fulfillment.shipment.returned": Readonly<{ shipmentId: string; returnedAt: string }> }>;

/** Part of the consumption's stored identity: a repeat with another reason is refused, so never reword it. */
const ORDER_SHIPPED_REASON = "Order shipped";
/** The same, for an order that ended while its seller had it packed. */
const ORDER_ENDED_WHILE_PACKED_REASON = "Order ended while packed";

/**
 * Every Hold placed for or converted to one order, from the events themselves: the read models have
 * no row while they rebuild. Unlike Hold Source Lookup it has no bound, because a shipped order must
 * have all of its units taken out of stock.
 */
const ORDER_HOLD_STREAMS_SQL = `SELECT DISTINCT stream_id
     FROM event_store_events
     WHERE tenant_id = $1
       AND event_type IN ('inventory.hold.placed', 'inventory.hold.converted')
       AND payload -> 'sourceRef' ->> 'orderId' = $2
     ORDER BY stream_id`;

/**
 * Takes an order's units out of stock when its shipment leaves. Each active order Hold is consumed,
 * which ends the Hold and lowers the item's Total Quantity in one step, so Available Quantity stays
 * the same. Holds that were released or already consumed are left alone.
 *
 * A shipment in exception can be delivered or returned without a recorded dispatch, so those facts
 * take its units out too. After a dispatch they find no active Hold.
 */
export function buildOrderDispatchWorkflowHandlers(
  services: Readonly<{ db: PgQueryable; holds: Pick<InventoryHoldServices, "commandHandler" | "getHoldState"> }>,
): ProjectorHandlerMap {
  async function consumeOrderHolds(
    event: Pick<TransportEvent, "streamId" | "tenantId" | "audit" | "trace">,
    shippedAt: string,
    invocation: ProjectorHandlerContext | undefined,
  ) {
    // Fulfillment stores a carrier's time as it came. Stock history reads only ISO times, so any other form
    // would make the item unreadable. An invalid time throws here, before anything is written.
    const consumedAt = new Date(shippedAt).toISOString();
    const { orderId, sellerAccountId } = await readShippedOrder(event.streamId, invocation);
    const context = withInventoryMutationTargetAccount(
      { tenantId: event.tenantId, audit: event.audit, trace: event.trace },
      sellerAccountId,
    );
    const { rows } = await services.db.query<{ stream_id: string }>(ORDER_HOLD_STREAMS_SQL, [event.tenantId, orderId]);

    for (const { stream_id: streamId } of rows) {
      invocation?.throwIfLeaseLost?.();
      const holdId = inventoryHoldIdFromStreamId(streamId);
      const hold = holdId ? await services.holds.getHoldState(holdId, sellerAccountId) : null;
      if (hold?.status !== "active" || hold.purpose !== "order") continue;
      await consumeOrderHold(
        services.holds,
        { streamId, consumedAt, consumptionReason: ORDER_SHIPPED_REASON },
        context,
      );
    }
  }

  return defineProjectorHandlers<ShipmentFacts>({
    // Subscribed so that it is part of the history `readShippedOrder` reads.
    "fulfillment.shipment.created": async () => undefined,
    "fulfillment.shipment.dispatched": (event, invocation) =>
      consumeOrderHolds(event, event.data.dispatchedAt, invocation),
    "fulfillment.shipment.delivered": (event, invocation) =>
      consumeOrderHolds(event, event.data.deliveredAt, invocation),
    "fulfillment.shipment.returned": (event, invocation) => consumeOrderHolds(event, event.data.returnedAt, invocation),
  });
}

async function consumeOrderHold(
  holds: Pick<InventoryHoldServices, "commandHandler">,
  { streamId, ...consumption }: Readonly<{ streamId: string; consumedAt: string; consumptionReason: string }>,
  context: Parameters<InventoryHoldServices["commandHandler"]>[0]["context"],
) {
  try {
    await holds.commandHandler({ streamId, command: { type: "ConsumeInventoryHold", ...consumption }, context });
  } catch (error) {
    if (!isStockContention(error)) throw error;
    throw createTransientProjectionError("Stock changed while an order's units were taken out of it.", {
      cause: error,
    });
  }
}

/**
 * Takes the units of an order that ended while packed out of stock, so that they don't go back on sale while they lie
 * in a parcel. The seller then says whether they are back.
 */
export function consumePackedOrderHold(
  holds: Pick<InventoryHoldServices, "commandHandler">,
  { holdId, endedAt }: Readonly<{ holdId: string; endedAt: string }>,
  context: Parameters<InventoryHoldServices["commandHandler"]>[0]["context"],
) {
  return consumeOrderHold(
    holds,
    {
      streamId: `inventory.hold-${holdId}`,
      consumedAt: new Date(endedAt).toISOString(),
      consumptionReason: ORDER_ENDED_WHILE_PACKED_REASON,
    },
    context,
  );
}

/** Not every later fact names the order and its seller; the shipment's creation, on the same stream, always does. */
async function readShippedOrder(streamId: string, invocation: ProjectorHandlerContext | undefined) {
  const history = (await invocation?.readSourceStreamHistory?.()) ?? [];
  const created = history.find((fact) => fact.type === "fulfillment.shipment.created")?.data;
  if (typeof created?.orderId !== "string" || typeof created.sellerAccountId !== "string") {
    throw new Error(`'${streamId}' left without a known order.`);
  }
  return { orderId: created.orderId, sellerAccountId: created.sellerAccountId };
}

function isStockContention(error: unknown): boolean {
  return (
    error instanceof InventoryStockChangePending ||
    (typeof error === "object" && error !== null && "code" in error && error.code === "concurrency_conflict")
  );
}
