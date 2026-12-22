import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { withPgTransaction, type PgTransactionalPool, type PostgresEventStore } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildChannelObservationHandlers, planChannelRecord } from "../integrations/observations";
import { buildChannelTrackingWriteBackHandlers } from "../integrations/tracking-writeback";
import { buildChannelRecordProjectionHandlers } from "../read-model/projection";
import type { ChannelPackagePlanPorts } from "./package-plan-ports";
import type { ChannelPickPorts } from "./pick-contract";
import { createPickSession } from "./pick-session";
import {
  createChannelPickReader,
  readChannelRecords,
  readReadyChannelRecords,
  unfinishedPostageBatches,
  visibleChannelRecords,
} from "../read-model/pick-orders";
import { readyQueue } from "../read-model/pick-queue";
import type { PostageLabelProvider } from "@chase-sets/postage-labels";
import {
  claimAmbiguousPostageOperation,
  claimPostageOperationForFinalization,
  claimReservedPostageOperation,
  expireInvokingPostageOperation,
  findActivePostagePurchases,
  findPostageOperationsByDigests,
  releasePostageOperationClaim,
  reservePostageOperation,
  transitionPostageOperation,
} from "../../shipments/read-model/postage-operation-authority";
import { createChannelPostage, type PostageOperations } from "./postage";
import { createTestModeLabelFunding, type ChannelAddressPort, type ChannelLabelFunding } from "./postage-contract";
import {
  appendChannelPackageEvent,
  packageDispatchedEvent,
  packagePackedEvent,
  packageWriteBackRetryQueuedEvent,
  recordDispatchedEvent,
} from "../integrations/package-events";
import {
  applyChannelPackageEvent,
  buildChannelPackageProjectionHandlers,
  readChannelPackagePages,
} from "../read-model/package-projection";
import {
  createChannelPackage,
  attachChannelPackageLabel,
  recordPackageWriteBack,
  type ChannelPackage,
} from "../domain/package-shipping";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type {
  ChannelPackagePackedPayload,
  ChannelPackageDispatchedPayload,
  ChannelPackageWriteBackPayload,
  ChannelPackageWriteBackRetryQueuedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { PickAccess } from "../read-model/pick-queue";

function lineValueCents(record: {
  currencyCode: string;
  lines: readonly { unitPriceAmount: string; quantity: number }[];
}): number | null {
  if (record.currencyCode !== "USD" || record.lines.length === 0) return null;
  let total = 0;
  for (const line of record.lines) {
    const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(line.unitPriceAmount);
    if (!match || !Number.isSafeInteger(line.quantity) || line.quantity < 0) return null;
    const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
    if (!Number.isSafeInteger(cents) || !Number.isSafeInteger(total + cents * line.quantity)) return null;
    total += cents * line.quantity;
  }
  return total;
}

function postgresPostageOperations(pool: PgTransactionalPool): PostageOperations {
  const subjectKind = "channel-fulfillment-record" as const;
  return {
    reserve: (input) => reservePostageOperation(pool, input),
    claimReserved: (operation) => claimReservedPostageOperation(pool, operation),
    claimFinalization: (operation) => claimPostageOperationForFinalization(pool, operation),
    claimAmbiguous: (operation) => claimAmbiguousPostageOperation(pool, operation),
    release: (claim) => releasePostageOperationClaim(pool, claim),
    transition: (input) => transitionPostageOperation(pool, input),
    expireInvoking: (operationId, tenantId) => expireInvokingPostageOperation(pool, operationId, tenantId),
    byDigests: (input) => findPostageOperationsByDigests(pool, { ...input, subjectKind }),
    active: (input) => findActivePostagePurchases(pool, { ...input, subjectKind }),
  };
}

export function createChannelFulfillmentRuntime(
  pool: PgTransactionalPool,
  store: PostgresEventStore,
  ports?: Partial<ChannelPackagePlanPorts & ChannelPickPorts & ChannelAddressPort> &
    Readonly<{ postageLabelProvider?: PostageLabelProvider; channelLabelFunding?: ChannelLabelFunding }>,
) {
  const append = (input: Parameters<EventStore["appendToStream"]>[0]) =>
    withPgTransaction(pool, async (db) => {
      const stored = await store.appendToStreamInTransaction(db, input);
      // The stream is the private record. Never duplicate its addresses in the authority projection.
      const handlers = buildChannelRecordProjectionHandlers(db);
      for (const event of stored) await handlers[event.eventType]?.(toTransportEvent(event));
      return stored;
    });
  const observationHandlers = buildChannelObservationHandlers(store, append, ports);
  const trackingWriteBackHandlers = buildChannelTrackingWriteBackHandlers(store, append);
  const provider = ports?.postageLabelProvider;
  const reader = createChannelPickReader(pool, store, ports ?? {});
  const postage = createChannelPostage({
    store,
    records: async (access, recordIds) =>
      (await readReadyChannelRecords(pool, store, ports ?? {}, access, recordIds)) ?? [],
    visible: (access, recordIds) => visibleChannelRecords(pool, store, access, recordIds),
    unfinishedBatches: (input) => unfinishedPostageBatches(pool, input),
    queue: (access, cursor, exclude) => readyQueue(pool, ports ?? {}, access, cursor, exclude),
    plan: (order) => planChannelRecord(order, ports ?? {}),
    entries: (access, recordIds, includeDispatched) =>
      readChannelRecords(pool, store, access, recordIds, includeDispatched),
    packageState: (packageIds) => readChannelPackagePages(pool, packageIds),
    operations: postgresPostageOperations(pool),
    provider,
    shipTo: ports?.channelShipToResolver,
    funding: ports?.channelLabelFunding ?? createTestModeLabelFunding(provider),
  });

  async function loadPackage(actor: PickAccess, context: EventStoreContext, packageId: string, attempt: string) {
    const batch = await postage.batch(actor, context, attempt);
    const view = batch?.packages.find((candidate) => candidate.recordId === packageId);
    if (!batch || !view || view.state !== "bought") return null;
    const entries = await readChannelRecords(
      pool,
      store,
      actor,
      view.orders.map((order) => order.recordId),
      true,
    );
    if (entries.length !== view.orders.length) return null;
    let pkg: ChannelPackage = createChannelPackage({
      packageId,
      sellerAccountId: actor.accountId,
      tenantId: context.tenantId,
      members: entries.map((entry) => ({
        recordId: entry.record.channelFulfillmentRecordId,
        externalOrderReference: entry.record.externalOrderReference,
        connectionId: entry.record.connectionId,
        providerKey: entry.record.providerKey,
        trackingEligible: view.mailpiece !== "letter",
        mailpieceClass: view.mailpiece,
        orderValueCents: lineValueCents(entry.record),
        lines: entry.record.lines.map((line) => ({
          lineId: line.saleKey.orderLineIdentity,
          quantity: line.quantity,
          packedQuantity: 0,
        })),
      })),
      purchase: view,
      records: entries.map((entry) => ({
        channelFulfillmentRecordId: entry.record.channelFulfillmentRecordId,
        externalOrderReference: entry.record.externalOrderReference,
      })),
      labelOrder: batch.packages.findIndex((candidate) => candidate.recordId === packageId),
    });
    const recordVersions = new Map(entries.map((entry) => [entry.record.channelFulfillmentRecordId, entry.version]));
    const recordTenants = new Map(entries.map((entry) => [entry.record.channelFulfillmentRecordId, entry.tenantId]));
    if (!view.labelReference || !view.providerMode)
      return { package: pkg, version: 0, batchId: batch.batch, recordVersions, recordTenants };
    pkg = attachChannelPackageLabel(pkg, {
      mode: view.providerMode,
      labelReference: view.labelReference,
      labelDocumentUrl: view.labelUrl ?? null,
      trackingIdentifier: view.trackingIdentifier ?? null,
      publicTrackingUrl: view.publicTrackingUrl ?? null,
      carrierName: view.carrierName ?? null,
      labelOrder: pkg.labelOrder,
    });
    const history = await readCompleteStream(store, { streamId: `fulfillment.channel-package-${packageId}` });
    for (const event of history) pkg = applyPackageEventToDomain(pkg, event as never);
    return {
      package: pkg,
      version: history.at(-1)?.streamVersion ?? 0,
      batchId: batch.batch,
      recordVersions,
      recordTenants,
    };
  }

  function applyPackageEventToDomain(pkg: ChannelPackage, event: Parameters<typeof applyChannelPackageEvent>[1]) {
    if (event.eventType === "fulfillment.channel-package.packed") {
      const data = event.payload as ChannelPackagePackedPayload;
      return {
        ...pkg,
        members: data.members.map((member) => ({
          ...pkg.members.find((item) => item.recordId === member.recordId)!,
          lines: member.lines,
        })),
        packing: "packed" as const,
        packedAt: data.occurredAt,
      };
    }
    if (event.eventType === "fulfillment.channel-package.dispatched") {
      const data = event.payload as ChannelPackageDispatchedPayload;
      return {
        ...pkg,
        dispatchedAt: data.occurredAt,
        members: pkg.members.map((member) => {
          const dispatched = data.members.find((candidate) => candidate.recordId === member.recordId);
          return dispatched
            ? {
                ...member,
                writeBackHistory: [
                  ...(member.writeBackHistory ?? []),
                  {
                    kind: dispatched.kind,
                    labelReference: data.labelReference,
                    attemptKey: dispatched.attemptKey,
                    state: dispatched.state === "pending" ? ("queued" as const) : dispatched.state,
                    at: data.occurredAt,
                    ...(dispatched.reason ? { reason: dispatched.reason } : {}),
                  },
                ],
              }
            : member;
        }),
      };
    }
    if (event.eventType === "fulfillment.channel-package.write-back-retry-queued") {
      const data = event.payload as ChannelPackageWriteBackRetryQueuedPayload;
      return {
        ...pkg,
        members: pkg.members.map((member) =>
          member.recordId !== data.recordId
            ? member
            : {
                ...member,
                writeBackHistory: [
                  ...(member.writeBackHistory ?? []),
                  {
                    kind: data.kind,
                    labelReference: data.labelReference,
                    attemptKey: data.attemptKey,
                    state: "queued" as const,
                    at: data.occurredAt,
                  },
                ],
              },
        ),
      };
    }
    if (event.eventType === "fulfillment.channel-package.write-back-recorded") {
      const data = event.payload as ChannelPackageWriteBackPayload;
      return recordPackageWriteBack(pkg, {
        recordId: data.recordId,
        labelReference: data.labelReference,
        attemptKey: data.attemptKey,
        kind: data.kind,
        state: data.state,
        at: data.occurredAt,
        ...(data.reason ? { reason: data.reason } : {}),
      });
    }
    return pkg;
  }

  const packageShipping = {
    async pack(
      actor: PickAccess,
      context: EventStoreContext,
      input: Readonly<{
        packageId: string;
        attempt: string;
        expectedVersion: number;
        mode: "all" | "line";
        counts?: Readonly<Record<string, number>>;
      }>,
    ) {
      const loaded = await loadPackage(actor, context, input.packageId, input.attempt);
      if (!loaded) throw new Error("package_not_found");
      if (loaded.version !== input.expectedVersion) throw new Error("stale_package");
      const event = packagePackedEvent(loaded.package, {
        batchId: loaded.batchId,
        at: new Date().toISOString(),
        packageVersion: loaded.version + 1,
        mode: input.mode,
        counts: input.counts,
      });
      const stored = await appendChannelPackageEvent(store, {
        packageId: input.packageId,
        expectedVersion: loaded.version || "no_stream",
        context,
        event,
      });
      return {
        packageId: input.packageId,
        version: stored.at(-1)?.streamVersion ?? loaded.version + 1,
        status: "packed",
      };
    },
    async dispatch(
      actor: PickAccess,
      context: EventStoreContext,
      input: Readonly<{ packageId: string; attempt: string; expectedVersion: number; idempotencyKey: string }>,
    ) {
      const loaded = await loadPackage(actor, context, input.packageId, input.attempt);
      if (!loaded) throw new Error("package_not_found");
      if (loaded.package.dispatchedAt)
        return { packageId: input.packageId, version: loaded.version, status: "dispatched", intents: [] };
      if (loaded.version !== input.expectedVersion) throw new Error("stale_package");
      const next = packageDispatchedEvent(loaded.package, {
        batchId: loaded.batchId,
        at: new Date().toISOString(),
        packageVersion: loaded.version + 1,
        attemptKey: input.idempotencyKey,
      });
      if (!store.appendToStreams) throw new Error("package_dispatch_unavailable");
      const memberEvents = loaded.package.members.map((member) => {
        const record = loaded.package.records.find(
          (candidate) => candidate.channelFulfillmentRecordId === member.recordId,
        );
        const recordVersion = loaded.recordVersions.get(member.recordId);
        if (!record || recordVersion === undefined) throw new Error("package_record_unavailable");
        return {
          streamId: `fulfillment.channel-fulfillment-record-${member.recordId}`,
          expectedVersion: recordVersion,
          wakeSourceContextName: "fulfillment" as const,
          context: {
            ...context,
            tenantId: (loaded.recordTenants.get(member.recordId) ?? context.tenantId) as EventStoreContext["tenantId"],
          },
          events: [
            recordDispatchedEvent({
              recordId: member.recordId,
              sellerAccountId: loaded.package.sellerAccountId,
              packageId: input.packageId,
              labelReference: String(loaded.package.label!.labelReference),
              trackingIdentifier: loaded.package.label!.trackingIdentifier,
              dispatchedAt: String(next.event.payload.occurredAt),
            }),
          ],
        };
      });
      const stored = await store.appendToStreams([
        {
          streamId: `fulfillment.channel-package-${input.packageId}`,
          expectedVersion: loaded.version || "no_stream",
          wakeSourceContextName: "fulfillment",
          context,
          events: [next.event],
        },
        ...memberEvents,
      ]);
      return {
        packageId: input.packageId,
        version:
          stored
            .find((result) => result.streamId === `fulfillment.channel-package-${input.packageId}`)
            ?.storedEvents.at(-1)?.streamVersion ?? loaded.version + 1,
        status: "dispatched",
        intents: next.intents,
      };
    },
    async retryTracking(
      actor: PickAccess,
      context: EventStoreContext,
      input: Readonly<{
        packageId: string;
        recordId: string;
        attempt: string;
        expectedVersion: number;
        attemptKey: string;
      }>,
    ) {
      const loaded = await loadPackage(actor, context, input.packageId, input.attempt);
      if (!loaded) throw new Error("package_not_found");
      if (loaded.version !== input.expectedVersion) throw new Error("stale_package");
      const next = packageWriteBackRetryQueuedEvent(loaded.package, {
        batchId: loaded.batchId,
        at: new Date().toISOString(),
        packageVersion: loaded.version + 1,
        recordId: input.recordId,
        attemptKey: input.attemptKey,
      });
      if (!next.event || !next.intent)
        return {
          packageId: input.packageId,
          recordId: input.recordId,
          version: loaded.version,
          status: "tracking-retry-already-queued",
          intent: null,
        };
      const stored = await appendChannelPackageEvent(store, {
        packageId: input.packageId,
        expectedVersion: loaded.version || "no_stream",
        context,
        event: next.event,
      });
      return {
        packageId: input.packageId,
        recordId: input.recordId,
        version: stored.at(-1)?.streamVersion ?? loaded.version + 1,
        status: "tracking-retry-queued",
        intent: next.intent,
      };
    },
  };

  return {
    picks: { ...reader, session: createPickSession(pool, store, reader) },
    postage,
    packageShipping,
    observationHandlers,
    trackingWriteBackHandlers,
    projector: createProjectionHandlerSet({
      projectionName: "fulfillment-channel-record-projection",
      handlers: {
        ...buildChannelRecordProjectionHandlers(pool),
        ...buildChannelPackageProjectionHandlers(pool),
      },
    }),
  };
}
