import type {
  ChannelPackageDispatchedPayload,
  ChannelPackageLabelVoidedPayload,
  ChannelPackagePackedPayload,
  ChannelPackageWriteBackPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventRecordToStore, EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import {
  type ChannelPackage,
  type PackageWriteBackIntent,
  dispatchChannelPackage,
  packAllChannelPackage,
  packChannelPackage,
  packChannelPackageLines,
  recordPackageWriteBack,
  voidChannelPackageLabel,
} from "../domain/package-shipping";

export const channelPackageStream = (packageId: string) => `fulfillment.channel-package-${packageId}`;

export type ChannelPackageEventType =
  | "fulfillment.channel-package.packed"
  | "fulfillment.channel-package.label-voided"
  | "fulfillment.channel-package.dispatched"
  | "fulfillment.channel-package.write-back-recorded";

type PackageEventPayload =
  | ChannelPackagePackedPayload
  | ChannelPackageLabelVoidedPayload
  | ChannelPackageDispatchedPayload
  | ChannelPackageWriteBackPayload;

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

export function packageLabelVoidedEvent(
  pkg: ChannelPackage,
  input: Readonly<{ batchId: string; at: string; packageVersion: number }>,
): EventRecordToStore {
  if (!pkg.label) throw new Error("A package label is required before it can be voided.");
  const next = voidChannelPackageLabel(pkg, input.at);
  if (next.label) throw new Error("Voiding a package label did not clear it.");
  return {
    eventType: "fulfillment.channel-package.label-voided",
    payload: {
      ...base(pkg, input.batchId, input.at, input.packageVersion),
      labelReference: pkg.label.labelReference,
      voidedAt: input.at,
    } satisfies ChannelPackageLabelVoidedPayload,
  };
}

export function packageDispatchedEvent(
  pkg: ChannelPackage,
  input: Readonly<{ batchId: string; at: string; packageVersion: number; attemptKey: string }>,
): Readonly<{ event: EventRecordToStore; intents: readonly PackageWriteBackIntent[] }> {
  const dispatched = dispatchChannelPackage(pkg, input.at, input.attemptKey);
  if (!pkg.label) throw new Error("A package label is required before dispatch.");
  const memberIntents = dispatched.intents.map((intent) => ({
    recordId: intent.recordId,
    externalOrderReference: intent.externalOrderReference,
    kind: "tracking" as const,
    attemptKey: intent.attemptKey,
    state: "pending" as const,
  }));
  const untracked = pkg.members
    .filter((member) => !member.trackingEligible)
    .map((member) => ({
      recordId: member.recordId,
      externalOrderReference: member.externalOrderReference,
      kind: "shipped-no-tracking" as const,
      attemptKey: `${input.attemptKey}:${member.recordId}`,
      state: "pending" as const,
    }));
  return {
    event: {
      eventType: "fulfillment.channel-package.dispatched",
      payload: {
        ...base(pkg, input.batchId, input.at, input.packageVersion),
        labelReference: pkg.label.labelReference,
        trackingIdentifier: pkg.label.trackingIdentifier,
        providerMode: pkg.label.mode,
        members: [...memberIntents, ...untracked],
      } satisfies ChannelPackageDispatchedPayload,
    },
    intents: dispatched.intents,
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
    } satisfies ChannelPackageWriteBackPayload,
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
