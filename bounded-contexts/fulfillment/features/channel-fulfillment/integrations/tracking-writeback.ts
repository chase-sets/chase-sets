import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createTransientProjectionError, defineProjectorHandlers } from "@chase-sets/event-core/projector";
import type {
  ChannelTrackingWriteBackReportedPayload,
  ChannelsEventPayloads,
} from "@chase-sets/event-core/public-event-payloads";
import type { EventRecordToStore, StoredEvent } from "@chase-sets/event-core/storage";
import type { TypedTransportEvent } from "@chase-sets/event-core/transport";
import type { FulfillmentEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { channelPackageStream } from "./package-events";

type Dispatched = StoredEvent<
  "fulfillment.channel-package.dispatched",
  FulfillmentEventPayloads["fulfillment.channel-package.dispatched"]
>;
type WriteBack = StoredEvent<
  "fulfillment.channel-package.write-back-recorded",
  FulfillmentEventPayloads["fulfillment.channel-package.write-back-recorded"]
>;

function dispatchedEvent(history: readonly StoredEvent[]): Dispatched | undefined {
  return [...history]
    .reverse()
    .find((event): event is Dispatched => event.eventType === "fulfillment.channel-package.dispatched");
}

function alreadyRecorded(history: readonly StoredEvent[], operationId: string): boolean {
  return history.some(
    (event): event is WriteBack =>
      event.eventType === "fulfillment.channel-package.write-back-recorded" &&
      event.payload.operationId === operationId,
  );
}

/** Projects a settled Channels write-back outcome back into the package stream. */
export function buildChannelTrackingWriteBackHandlers(
  store: Pick<EventStore, "readStream">,
  append: EventStore["appendToStream"],
) {
  async function record(event: TypedTransportEvent<ChannelTrackingWriteBackReportedPayload>) {
    const { data, tenantId, audit } = event;
    const kind = data.kind ?? "tracking";
    const streamId = channelPackageStream(data.packageId);
    const history = await readCompleteStream(store, { streamId }).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "infrastructure_failure")
        throw createTransientProjectionError("Unable to read channel package.");
      throw error;
    });
    if (alreadyRecorded(history, data.operationId)) return;
    const dispatched = dispatchedEvent(history);
    const retry = [...history]
      .reverse()
      .find(
        (entry) =>
          entry.eventType === "fulfillment.channel-package.write-back-retry-queued" &&
          entry.payload.recordId === data.recordId &&
          entry.payload.labelReference === data.labelReference &&
          entry.payload.externalOrderReference === data.externalOrderReference &&
          entry.payload.attemptKey === data.attemptKey,
      );
    const member = dispatched?.payload.members.find((candidate) => candidate.recordId === data.recordId);
    if (
      !dispatched ||
      !member ||
      member.kind !== kind ||
      (!retry && member.attemptKey !== data.attemptKey) ||
      member.externalOrderReference !== data.externalOrderReference ||
      dispatched.payload.labelReference !== data.labelReference
    ) {
      throw createTransientProjectionError("Tracking write-back arrived before its package dispatch.");
    }
    const packageVersion = (history.at(-1)?.streamVersion ?? 0) + 1;
    const payload: FulfillmentEventPayloads["fulfillment.channel-package.write-back-recorded"] = {
      packageId: dispatched.payload.packageId,
      batchId: dispatched.payload.batchId,
      purchaseRecordId: dispatched.payload.purchaseRecordId,
      sellerAccountId: dispatched.payload.sellerAccountId,
      occurredAt: data.occurredAt,
      packageVersion,
      recordId: data.recordId,
      externalOrderReference: data.externalOrderReference,
      labelReference: data.labelReference,
      attemptKey: data.attemptKey,
      kind,
      state: data.state,
      operationId: data.operationId,
      ...(data.reason ? { reason: data.reason } : {}),
    };
    try {
      await append({
        streamId,
        expectedVersion: history.at(-1)?.streamVersion ?? "no_stream",
        wakeSourceContextName: "fulfillment",
        context: {
          tenantId: dispatched.tenantId || tenantId,
          audit: { ...audit, forAccountId: dispatched.forAccountId || audit.forAccountId },
        },
        events: [
          { eventType: "fulfillment.channel-package.write-back-recorded", payload } satisfies EventRecordToStore,
        ],
      });
    } catch (error) {
      if (
        error instanceof Error &&
        "code" in error &&
        (error.code === "concurrency_conflict" || error.code === "infrastructure_failure")
      )
        throw createTransientProjectionError("Retry tracking write-back against committed package history.");
      throw error;
    }
  }

  return defineProjectorHandlers<ChannelsEventPayloads>({ "channels.tracking-writeback.reported": record });
}
