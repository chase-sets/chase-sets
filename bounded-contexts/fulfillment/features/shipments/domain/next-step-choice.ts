import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { isStoreConflict } from "@chase-sets/platform-runtime/commit-outcome";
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

type ChoiceKey = Readonly<{
  eventStore: EventStore;
  context: EventStoreContext;
  key: string;
  shipmentId: string;
  sellerAccountId: string;
}>;

function choiceStreamId({ context, sellerAccountId, key }: ChoiceKey): string {
  const tenantId = String(context.tenantId);
  const digest = fulfillmentMutationKeyDigest({ tenantId, sellerAccountId, subjectKind: "shipment", key });
  // Not a `fulfillment.shipment-` stream: those are shipments and their finished attempts.
  return `fulfillment.next-shipment-step-${tenantId}-${sellerAccountId}-${digest}`;
}

async function readChoice(input: ChoiceKey) {
  const events = await readCompleteStream(input.eventStore, { streamId: choiceStreamId(input) });
  if (events.length === 0) return null;
  assertCompleteHistoryTenant(events, String(input.context.tenantId));
  const { payload, eventType } = events[0]!;
  const action = SHIPMENT_ACTION_NAMES.find((name) => name === payload.action);
  if (events.length !== 1 || eventType !== SHIPMENT_NEXT_STEP_CHOSEN || !action) {
    throw new ShipmentHistoryPoisonedError();
  }
  if (payload.shipmentId !== input.shipmentId) throw new FulfillmentMutationConflictError(keyUsedForAnotherRequest);
  return { action, requestHash: payload.requestHash };
}

/** The step already stored under a key, whether or not it was made, or null. A key of another shipment is refused. */
export async function readChosenShipmentStep(input: ChoiceKey): Promise<ShipmentActionName | null> {
  return (await readChoice(input))?.action ?? null;
}

/**
 * The step a request for "the next step" stands for. It is chosen once and stored under the request's key before
 * anything is done, so asking again with the key never means a later step, even when the first request did nothing.
 */
export async function chooseNextShipmentStep(
  input: ChoiceKey &
    Readonly<{
      request: Readonly<Record<string, unknown>>;
      choose: () => ShipmentActionName;
    }>,
): Promise<ShipmentActionName> {
  const tenantId = String(input.context.tenantId);
  const { sellerAccountId, shipmentId } = input;
  const requestHash = fulfillmentMutationRequestHash({
    commandKind: "next-step",
    tenantId,
    sellerAccountId,
    shipmentId,
    request: input.request,
  });

  const chosen = async () => {
    const choice = await readChoice(input);
    if (choice && choice.requestHash !== requestHash) {
      throw new FulfillmentMutationConflictError(keyUsedForAnotherRequest);
    }
    return choice?.action ?? null;
  };

  const before = await chosen();
  if (before) return before;
  const action = input.choose();
  try {
    await input.eventStore.appendToStream({
      streamId: choiceStreamId(input),
      expectedVersion: "no_stream",
      context: input.context,
      events: [
        { eventType: SHIPMENT_NEXT_STEP_CHOSEN, payload: { schemaVersion: 1, shipmentId, action, requestHash } },
      ],
    });
    return action;
  } catch (error) {
    if (!isStoreConflict(error)) throw error;
  }
  // The same request, sent twice at once, chose first.
  const other = await chosen();
  if (!other) throw new ShipmentHistoryPoisonedError();
  return other;
}
