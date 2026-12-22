import type {
  ChannelPackageDispatchedPayload,
  ChannelPackagePackedPayload,
  ChannelPackageWriteBackRetryQueuedPayload,
  ChannelPackageWriteBackPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventRecordToStore, EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import {
  type ChannelPackage,
  type PackageWriteBackIntent,
  dispatchChannelPackage,
  isTrackedChannel,
  packAllChannelPackage,
  packChannelPackage,
  packChannelPackageLines,
  recordPackageWriteBack,
  retryRejectedTrackingWriteBack,
} from "../domain/package-shipping";

export const channelPackageStream = (packageId: string) => `fulfillment.channel-package-${packageId}`;

export type ChannelPackageEventType =
  | "fulfillment.channel-package.packed"
  | "fulfillment.channel-package.dispatched"
  | "fulfillment.channel-package.write-back-recorded"
  | "fulfillment.channel-package.write-back-retry-queued";

type PackageEventPayload =
  | ChannelPackagePackedPayload
  | ChannelPackageDispatchedPayload
  | ChannelPackageWriteBackPayload
  | ChannelPackageWriteBackRetryQueuedPayload;

function base(pkg: ChannelPackage, batchId: string, at: string, packageVersion: number) {
  return {
    packageId: pkg.packageId,
    batchId,
    purchaseRecordId: pkg.purchase?.recordId ?? pkg.packageId,
    sellerAccountId: pkg.sellerAccountId,
    occurredAt: at,
    packageVersion,
  };
}

export function packagePackedEvent(
  pkg: ChannelPackage,
  input: Readonly<{
    batchId: string;
    at: string;
    packageVersion: number;
    mode: "all" | "line";
    counts?: Readonly<Record<string, number>>;
  }>,
): EventRecordToStore {
  const next =
    input.mode === "all"
      ? packAllChannelPackage(pkg, input.at)
      : input.counts
        ? packChannelPackageLines(pkg, input.counts, input.at)
        : packChannelPackage(pkg, input.at);
  return {
    eventType: "fulfillment.channel-package.packed",
    payload: {
      ...base(pkg, input.batchId, input.at, input.packageVersion),
      mode: input.mode,
      members: next.members.map((member) => ({
        recordId: member.recordId,
        externalOrderReference: member.externalOrderReference,
        lines: (member.lines ?? []).map((line) => ({ ...line })),
      })),
    } satisfies ChannelPackagePackedPayload,
  };
}

export function packageDispatchedEvent(
  pkg: ChannelPackage,
  input: Readonly<{ batchId: string; at: string; packageVersion: number; attemptKey: string }>,
): Readonly<{ event: EventRecordToStore; intents: readonly PackageWriteBackIntent[] }> {
  const dispatched = dispatchChannelPackage(pkg, input.at, input.attemptKey);
  if (!pkg.label) throw new Error("A package label is required before dispatch.");
  const members = dispatched.package.members.map((member) => {
    const history = [...(member.writeBackHistory ?? [])]
      .reverse()
      .find((entry) => entry.labelReference === pkg.label!.labelReference);
    if (!history) throw new Error("A dispatched package member needs write-back history.");
    return {
      recordId: member.recordId,
      externalOrderReference: member.externalOrderReference,
      connectionId: member.connectionId,
      providerKey: member.providerKey,
      kind: history.kind,
      attemptKey: history.attemptKey,
      state: history.state === "queued" ? ("pending" as const) : ("not-sent" as const),
      ...(history.reason ? { reason: history.reason } : {}),
      lines: member.lines?.map((line) => ({ lineId: line.lineId, packedQuantity: line.packedQuantity })) ?? [],
    };
  });
  // These durable pending intents are the handoff for the tracking and shipped-message
  // write-back queue and its connector-extension executor. This context never contacts a provider.
  return {
    event: {
      eventType: "fulfillment.channel-package.dispatched",
      payload: {
        ...base(pkg, input.batchId, input.at, input.packageVersion),
        labelReference: pkg.label.labelReference,
        trackingIdentifier: pkg.label.trackingIdentifier,
        ...(pkg.label.publicTrackingUrl !== undefined ? { publicTrackingUrl: pkg.label.publicTrackingUrl } : {}),
        carrierName: pkg.label.carrierName ?? null,
        providerMode: pkg.label.mode,
        members,
      } satisfies ChannelPackageDispatchedPayload,
    },
    intents: dispatched.intents,
  };
}

export function recordDispatchedEvent(
  input: Readonly<{
    recordId: string;
    sellerAccountId: string;
    packageId: string;
    labelReference: string;
    trackingIdentifier: string | null;
    dispatchedAt: string;
  }>,
): EventRecordToStore {
  return {
    eventType: "fulfillment.channel-fulfillment-record.dispatched",
    payload: {
      channelFulfillmentRecordId: input.recordId,
      sellerAccountId: input.sellerAccountId,
      packageId: input.packageId,
      labelReference: input.labelReference,
      trackingIdentifier: input.trackingIdentifier,
      dispatchedAt: input.dispatchedAt,
    },
  };
}

export function packageWriteBackRecordedEvent(
  pkg: ChannelPackage,
  input: Readonly<{
    batchId: string;
    at: string;
    packageVersion: number;
    recordId: string;
    labelReference: string;
    attemptKey: string;
    kind: "tracking" | "shipped-no-tracking";
    state: "applied" | "rejected" | "unknown";
    reason?: string;
    operationId?: string;
  }>,
): EventRecordToStore {
  const next = recordPackageWriteBack(pkg, input);
  if (next === pkg) throw new Error("The write-back result does not match a pending package intent.");
  return {
    eventType: "fulfillment.channel-package.write-back-recorded",
    payload: {
      ...base(pkg, input.batchId, input.at, input.packageVersion),
      recordId: input.recordId,
      externalOrderReference: pkg.members.find((member) => member.recordId === input.recordId)!.externalOrderReference,
      labelReference: input.labelReference,
      attemptKey: input.attemptKey,
      kind: input.kind,
      state: input.state,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.operationId ? { operationId: input.operationId } : {}),
    } satisfies ChannelPackageWriteBackPayload,
  };
}

export function packageWriteBackRetryQueuedEvent(
  pkg: ChannelPackage,
  input: Readonly<{ batchId: string; at: string; packageVersion: number; recordId: string; attemptKey: string }>,
): Readonly<{ event: EventRecordToStore | null; intent: PackageWriteBackIntent | null }> {
  const next = retryRejectedTrackingWriteBack(pkg, {
    recordId: input.recordId,
    attemptKey: input.attemptKey,
    at: input.at,
  });
  if (!next.intent) return { event: null, intent: null };
  const { providerKey } = next.intent;
  if (!isTrackedChannel(providerKey)) throw new Error("tracking_retry_failed");
  return {
    event: {
      eventType: "fulfillment.channel-package.write-back-retry-queued",
      payload: {
        ...base(pkg, input.batchId, input.at, input.packageVersion),
        recordId: input.recordId,
        externalOrderReference: next.intent.externalOrderReference,
        labelReference: next.intent.labelReference,
        attemptKey: next.intent.attemptKey,
        kind: next.intent.kind,
        connectionId: next.intent.connectionId,
        providerKey,
        ...(next.intent.kind === "tracking"
          ? {
              carrierName: next.intent.carrierName ?? "",
              trackingIdentifier: next.intent.trackingIdentifier ?? "",
              ...(next.intent.publicTrackingUrl !== undefined
                ? { publicTrackingUrl: next.intent.publicTrackingUrl }
                : {}),
            }
          : {}),
      } satisfies ChannelPackageWriteBackRetryQueuedPayload,
    },
    intent: next.intent,
  };
}

/** Append one package fact with the event-store's optimistic version guard. */
export async function appendChannelPackageEvent(
  store: EventStore,
  input: Readonly<{
    packageId: string;
    expectedVersion: number | "no_stream" | "any";
    context: EventStoreContext;
    event: EventRecordToStore;
  }>,
) {
  return store.appendToStream({
    streamId: channelPackageStream(input.packageId),
    expectedVersion: input.expectedVersion,
    wakeSourceContextName: "fulfillment",
    context: input.context,
    events: [input.event],
  });
}

export type ChannelPackageEvent = StoredEvent<ChannelPackageEventType, PackageEventPayload>;
