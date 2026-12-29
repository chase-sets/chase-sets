import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  assertCompleteHistoryTenant,
  FulfillmentMutationConflictError,
  fulfillmentMutationKeyDigest,
  fulfillmentMutationRequestHash,
  ShipmentHistoryPoisonedError,
} from "./mutation-attempt";
import { SHIPMENT_ACTION_NAMES, type ShipmentActionName } from "./shipment-action";

export const SHIPMENT_NEXT_STEP_CHOSEN = "fulfillment.shipment-next-step-chosen.v1";

/** What a caller is told whose key already stands for something else. */
export const keyUsedForAnotherRequest = "This idempotency key was already used for another request. Use a new key.";

/**
 * The step a request for "the next step" stands for. It is chosen once and stored under the request's key before
 * anything is done, so asking again with the key never means a later step, even when the first request did nothing.
 */
export async function chooseNextShipmentStep(
  input: Readonly<{
    eventStore: EventStore;
    context: EventStoreContext;
    key: string;
    shipmentId: string;
    sellerAccountId: string;
    request: Readonly<Record<string, unknown>>;
    choose: () => ShipmentActionName;
  }>,
): Promise<ShipmentActionName> {
  const tenantId = String(input.context.tenantId);
  const { sellerAccountId, shipmentId } = input;
  const digest = fulfillmentMutationKeyDigest({ tenantId, sellerAccountId, subjectKind: "shipment", key: input.key });
  // Not a `fulfillment.shipment-` stream: those are shipments and their finished attempts.
  const streamId = `fulfillment.next-shipment-step-${tenantId}-${sellerAccountId}-${digest}`;
  const requestHash = fulfillmentMutationRequestHash({
    commandKind: "next-step",
    tenantId,
    sellerAccountId,
    shipmentId,
    request: input.request,
  });

  const chosen = async () => {
    const events = await readCompleteStream(input.eventStore, { streamId });
    if (events.length === 0) return null;
    assertCompleteHistoryTenant(events, tenantId);
    const action = SHIPMENT_ACTION_NAMES.find((name) => name === events[0]!.payload.action);
    if (events.length !== 1 || events[0]!.eventType !== SHIPMENT_NEXT_STEP_CHOSEN || !action) {
      throw new ShipmentHistoryPoisonedError();
    }
    if (events[0]!.payload.shipmentId !== shipmentId || events[0]!.payload.requestHash !== requestHash) {
      throw new FulfillmentMutationConflictError(keyUsedForAnotherRequest);
    }
    return action;
  };

  const before = await chosen();
  if (before) return before;
  const action = input.choose();
  try {
    await input.eventStore.appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context: input.context,
      events: [
        { eventType: SHIPMENT_NEXT_STEP_CHOSEN, payload: { schemaVersion: 1, shipmentId, action, requestHash } },
      ],
    });
    return action;
  } catch (error) {
    if ((error as { code?: unknown })?.code !== "concurrency_conflict") throw error;
  }
  // The same request, sent twice at once, chose first.
  const other = await chosen();
  if (!other) throw new ShipmentHistoryPoisonedError();
  return other;
}
