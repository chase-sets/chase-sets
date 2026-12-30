import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import { SupportDomainError } from "../domain/common";
import { evolveSupportRequest, initialSupportRequestState, type SupportRequestEvent } from "../domain/domain";

export const ORDER_CASE_CLAIMED_EVENT = "support.order-open-case.claimed";

export function orderCaseStreamId(orderId: string): string {
  return `support.order-open-case-${orderId}`;
}

export function caseAlreadyOpen(): SupportDomainError {
  return new SupportDomainError("A support case is already open for this order.");
}

/**
 * An order has at most one open case. Every order has a stream that names the case opened last. This refuses while
 * that case is open and otherwise returns the append that names the new one, which the caller stores in the same
 * transaction as the case. Of two opens at once, one meets a version conflict. Nothing has to give the place back:
 * whether a case is still open is read from its own stream, so a rebuild of the pages changes nothing here.
 */
export async function claimOrderCase(
  eventStore: EventStore,
  params: Readonly<{ orderId: string; supportRequestId: string; context: EventStoreContext }>,
): Promise<AppendToStreamInput> {
  const streamId = orderCaseStreamId(params.orderId);
  const last = (await readCompleteStream(eventStore, { streamId })).at(-1);
  const append = { streamId, expectedVersion: last?.streamVersion ?? ("no_stream" as const), context: params.context };
  if (last) {
    const holder = last.payload.supportRequestId;
    if (last.eventType !== ORDER_CASE_CLAIMED_EVENT || typeof holder !== "string")
      throw new Error("The order's support case record cannot be read.");
    // The same open again: its case is stored already, so storing it once more is what conflicts.
    if (holder === params.supportRequestId) return { ...append, events: [] };
    if (await isOpen(eventStore, holder)) throw caseAlreadyOpen();
  }
  return {
    ...append,
    events: [
      {
        eventType: ORDER_CASE_CLAIMED_EVENT,
        payload: { orderId: params.orderId, supportRequestId: params.supportRequestId },
      },
    ],
  };
}

/**
 * Refuses while a case that the pages show as open really is. The pages also know the cases from before orders had
 * a stream, but they follow a moment later, so each case they name is confirmed on its own stream.
 */
export async function refuseOpenCasesOnPages(
  eventStore: EventStore,
  shownAsOpen: readonly string[],
  supportRequestId: string | null,
): Promise<void> {
  for (const shown of shownAsOpen)
    if (shown !== supportRequestId && (await isOpen(eventStore, shown))) throw caseAlreadyOpen();
}

async function isOpen(eventStore: EventStore, supportRequestId: string): Promise<boolean> {
  const codec = createPassthroughDomainEventCodec<SupportRequestEvent>();
  const events = await readCompleteStream(eventStore, { streamId: `support.support-request-${supportRequestId}` });
  const { status } = events.reduce(
    (state, event) => evolveSupportRequest(state, codec.decode(event)),
    initialSupportRequestState,
  );
  return status !== "resolved" && status !== "closed" && status !== "cancelled";
}

/** Stores all of the appends or none. Returns what the first one stored. */
export async function appendTogether(eventStore: EventStore, inputs: readonly AppendToStreamInput[]) {
  if (!eventStore.appendToStreams) throw new Error("Opening a support case requires atomic multi-stream appends.");
  return (await eventStore.appendToStreams(inputs))[0]!.storedEvents;
}
