import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type {
  ChannelPackageDispatchedPayload,
  ChannelPackagePackedPayload,
  ChannelPackageWriteBackPayload,
  ChannelPackageWriteBackRetryQueuedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { AppendToStreamInput, EventStoreContext } from "@chase-sets/event-core/storage";
import {
  attachChannelPackageLabel,
  createChannelPackage,
  packAllChannelPackage,
  PackageShippingError,
  recordPackageWriteBack,
  type ChannelPackage,
} from "../domain/package-shipping";
import {
  appendChannelPackageEvent,
  channelPackageStream,
  packageDispatchedEvent,
  packagePackedEvent,
  packageWriteBackRetryQueuedEvent,
  recordDispatchedEvent,
} from "../integrations/package-events";
import type { applyChannelPackageEvent } from "../read-model/package-projection";
import type { ChannelRecordEntry } from "../read-model/pick-orders";
import type { PickAccess } from "../read-model/pick-queue";
import { packageKeyDigest } from "../domain/postage";
import { mapLimit } from "./postage";
import type { PostageBatch, PostageBatchPackage } from "./postage-contract";

/** Why a package was not marked shipped: `changed` covers one whose orders or label are no longer what was bought. */
export type PackageLeftReason = "changed" | "short" | "test-label" | "no-tracking";

type Loaded = Readonly<{
  package: ChannelPackage;
  version: number;
  batchId: string;
  entries: readonly ChannelRecordEntry[];
  /** The package's first order, which names its label's purchase. */
  recordId: string;
  /** A later purchase replaces its label: one that stands, or one nobody knows the outcome of yet. */
  replaced: boolean;
}>;

/** The package a bought label ships as: its first order's, or its own when it is another label for the order. */
const packageIdOf = (view: Pick<PostageBatchPackage, "recordId" | "packageId">) => view.packageId ?? view.recordId;

const packagesAtOnce = 4;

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

function boughtPackage(
  view: PostageBatchPackage,
  entries: readonly ChannelRecordEntry[],
  seller: Readonly<{ accountId: string; tenantId: string }>,
  labelOrder: number,
): ChannelPackage {
  const pkg = createChannelPackage({
    packageId: packageIdOf(view),
    sellerAccountId: seller.accountId,
    tenantId: seller.tenantId,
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
    labelOrder,
  });
  if (!view.labelReference || !view.providerMode) return pkg;
  return attachChannelPackageLabel(pkg, {
    mode: view.providerMode,
    labelReference: view.labelReference,
    labelDocumentUrl: view.labelUrl ?? null,
    trackingIdentifier: view.trackingIdentifier ?? null,
    publicTrackingUrl: view.publicTrackingUrl ?? null,
    carrierName: view.carrierName ?? null,
    labelOrder,
  });
}

function applyPackageEventToDomain(pkg: ChannelPackage, event: Parameters<typeof applyChannelPackageEvent>[1]) {
  if (event.eventType === "fulfillment.channel-package.packed") {
    const data = event.payload as ChannelPackagePackedPayload;
    const full = data.members.every((member) => member.lines.every((line) => line.packedQuantity === line.quantity));
    return {
      ...pkg,
      members: data.members.map((member) => ({
        ...pkg.members.find((item) => item.recordId === member.recordId)!,
        lines: member.lines,
      })),
      packing: full ? ("packed" as const) : ("packing" as const),
      packedAt: full ? data.occurredAt : pkg.packedAt,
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

/** The facts that say one package left: packed if it was not yet, dispatched, and each order it held. */
function shippedStreams(loaded: Loaded, context: EventStoreContext, at: string, attemptKey: string) {
  const { package: pkg, batchId, version, entries } = loaded;
  const packed = pkg.packing === "packed" ? pkg : packAllChannelPackage(pkg, at);
  const events =
    packed === pkg ? [] : [packagePackedEvent(pkg, { batchId, at, packageVersion: version + 1, mode: "all" })];
  const { event } = packageDispatchedEvent(packed, {
    batchId,
    at,
    packageVersion: version + events.length + 1,
    attemptKey,
  });
  const { labelReference, trackingIdentifier } = packed.label!;
  return [
    {
      streamId: channelPackageStream(pkg.packageId),
      expectedVersion: version || ("no_stream" as const),
      wakeSourceContextName: "fulfillment" as const,
      context,
      events: [...events, event],
    },
    // An order is marked shipped once, by its first package to leave. A second box of it is only
    // its own package leaving.
    ...entries
      .filter((entry) => !entry.dispatched)
      .map(({ record, tenantId, version: recordVersion }) => ({
        streamId: `fulfillment.channel-fulfillment-record-${record.channelFulfillmentRecordId}`,
        expectedVersion: recordVersion,
        wakeSourceContextName: "fulfillment" as const,
        context: { ...context, tenantId: tenantId as EventStoreContext["tenantId"] },
        events: [
          recordDispatchedEvent({
            recordId: record.channelFulfillmentRecordId,
            sellerAccountId: pkg.sellerAccountId,
            packageId: pkg.packageId,
            labelReference,
            trackingIdentifier,
            dispatchedAt: at,
          }),
        ],
      })),
  ];
}

function leftReason(error: unknown): PackageLeftReason {
  if (error instanceof PackageShippingError)
    switch (error.code) {
      case "lines-not-packed":
        return "short";
      case "test-label-not-dispatchable":
        return "test-label";
      case "tracking-required":
        return "no-tracking";
      case "label-required":
        return "changed";
    }
  if (conflicted(error)) return "changed";
  throw error;
}

/** Something else was recorded on one of the package's streams first. */
function conflicted(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "concurrency_conflict";
}

/** The purchase of the label a package ships with. */
export type ShippedLabel = Readonly<{ tenantId: string; sellerAccountId: string; keyDigest: string }>;

/** Packs and ships the packages of a bought label batch. A package is named by its first order. */
export function createChannelPackages({
  store,
  batch: readBatch,
  records,
  appendShipped = (_label, inputs) => store.appendToStreams!(inputs),
}: Readonly<{
  store: EventStore;
  /**
   * Records that a package left, only while its label is still bought and nobody asked to void it.
   * Refuses with `label-required` otherwise.
   */
  appendShipped?: (label: ShippedLabel, inputs: readonly AppendToStreamInput[]) => Promise<unknown>;
  batch: (actor: PickAccess, context: EventStoreContext, attempt: string) => Promise<PostageBatch | null>;
  /** These records, the seller's own and in the caller's scope, shipped or not. */
  records: (actor: PickAccess, recordIds: readonly string[]) => Promise<readonly ChannelRecordEntry[]>;
}>) {
  /** The named packages of a batch that have a label and whose every order can still be read. */
  async function load(
    actor: PickAccess,
    context: EventStoreContext,
    attempt: string,
    packageIds: readonly string[],
  ): Promise<ReadonlyMap<string, Loaded>> {
    const batch = await readBatch(actor, context, attempt);
    const wanted = new Set(packageIds);
    const views = [...(batch?.packages.entries() ?? [])].filter(
      ([, view]) => wanted.has(packageIdOf(view)) && view.state === "bought",
    );
    if (!batch || !views.length) return new Map();
    const orderIds = views.flatMap(([, view]) => view.orders.map((order) => order.recordId));
    const found = new Map(
      (await records(actor, orderIds)).map((entry) => [entry.record.channelFulfillmentRecordId, entry]),
    );
    const loaded = await mapLimit(views, packagesAtOnce, async ([index, view]): Promise<Loaded | null> => {
      const entries = view.orders.flatMap((order) => found.get(order.recordId) ?? []);
      if (entries.length !== view.orders.length) return null;
      const history = await readCompleteStream(store, { streamId: channelPackageStream(packageIdOf(view)) });
      return {
        package: history.reduce(
          (pkg, event) =>
            // Packing done under another label of this order says nothing about this package.
            event.eventType === "fulfillment.channel-package.packed" &&
            (event.payload as ChannelPackagePackedPayload).batchId !== batch.batch
              ? pkg
              : applyPackageEventToDomain(pkg, event as never),
          boughtPackage(view, entries, { accountId: actor.accountId, tenantId: context.tenantId }, index),
        ),
        version: history.at(-1)?.streamVersion ?? 0,
        batchId: batch.batch,
        entries,
        recordId: view.recordId,
        replaced: view.replaced === true || view.replacing === true,
      };
    });
    return new Map(loaded.flatMap((entry) => (entry ? [[entry.package.packageId, entry] as const] : [])));
  }

  const loadPackage = async (actor: PickAccess, context: EventStoreContext, packageId: string, attempt: string) =>
    (await load(actor, context, attempt, [packageId])).get(packageId) ?? null;

  return {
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
    /**
     * Marks packages shipped, packing any that are not. Each stands on its own: one that cannot ship
     * is left with its reason and the rest still ship. Repeating it ships nothing twice.
     */
    async ship(
      actor: PickAccess,
      context: EventStoreContext,
      input: Readonly<{ attempt: string; packageIds: readonly string[] }>,
    ) {
      if (!store.appendToStreams) throw new Error("package_shipping_unavailable");
      const packageIds = [...new Set(input.packageIds)];
      const packages = await load(actor, context, input.attempt, packageIds);
      const at = new Date().toISOString();
      const left: { packageId: string; reason: PackageLeftReason }[] = [];
      await mapLimit(packageIds, packagesAtOnce, async (packageId) => {
        const loaded = packages.get(packageId);
        if (loaded?.package.dispatchedAt) return;
        // A label a later purchase replaces is not the one the order ships with: not while its
        // replacement stands, and not while nobody knows whether the replacement was bought.
        if (!loaded || loaded.replaced) return void left.push({ packageId, reason: "changed" });
        const send = (from: Loaded) =>
          appendShipped(
            {
              tenantId: from.entries[0]!.tenantId,
              sellerAccountId: actor.accountId,
              keyDigest: packageKeyDigest(from.batchId, from.recordId),
            },
            shippedStreams(from, context, at, input.attempt),
          );
        try {
          await send(loaded);
        } catch (error) {
          let reason = leftReason(error);
          if (reason === "changed") {
            const now = await loadPackage(actor, context, packageId, input.attempt);
            // Another click may have shipped it a moment ago.
            if (now?.package.dispatchedAt) return;
            // Another box of the same order may have been marked shipped at the same moment and
            // moved the order on. This box is sent once more, as the order stands now.
            if (now && !now.replaced && conflicted(error)) {
              try {
                return void (await send(now));
              } catch (again) {
                reason = leftReason(again);
                if (
                  reason === "changed" &&
                  (await loadPackage(actor, context, packageId, input.attempt))?.package.dispatchedAt
                )
                  return;
              }
            }
          }
          left.push({ packageId, reason });
        }
      });
      return { shipped: packageIds.length - left.length, left };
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
}
