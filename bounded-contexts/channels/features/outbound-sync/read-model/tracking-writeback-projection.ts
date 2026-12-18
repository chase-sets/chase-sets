import type {
  ChannelPackageDispatchedPayload,
  ChannelPackageWriteBackRetryQueuedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { defineProjectorHandlers } from "@chase-sets/event-core/projector";
import type { FulfillmentEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { enqueueTrackingWriteBack } from "../api/tracking-writeback";

/** Enqueues one connection-subject operation for each tracked order in a dispatched package. */
export function buildTrackingWriteBackProjectionHandlers(db: PgQueryable) {
  return defineProjectorHandlers<
    Pick<
      FulfillmentEventPayloads,
      "fulfillment.channel-package.dispatched" | "fulfillment.channel-package.write-back-retry-queued"
    >
  >({
    "fulfillment.channel-package.dispatched": async ({
      data,
      tenantId,
    }: {
      data: ChannelPackageDispatchedPayload;
      tenantId: string;
    }) => {
      if (data.providerMode !== "production" || !data.trackingIdentifier || !data.carrierName) return;
      if (!data.carrierName || !["USPS", "UPS", "FedEx"].includes(data.carrierName)) return;
      const carrier = data.carrierName as "USPS" | "UPS" | "FedEx";
      for (const member of data.members) {
        if (
          member.state !== "pending" ||
          member.kind !== "tracking" ||
          !member.connectionId ||
          member.providerKey !== "tcgplayer"
        )
          continue;
        const payload = {
          kind: "tracking-writeback" as const,
          version: 1 as const,
          connectionId: member.connectionId,
          packageId: data.packageId,
          recordId: member.recordId,
          externalOrderReference: member.externalOrderReference,
          providerKey: "tcgplayer" as const,
          carrier,
          trackingIdentifier: data.trackingIdentifier,
          labelReference: data.labelReference,
          attemptKey: member.attemptKey,
          publicUrl: data.publicTrackingUrl ?? null,
          shippedMessage: null,
        };
        await enqueueTrackingWriteBack(db, {
          tenantId,
          sellerAccountId: data.sellerAccountId,
          payload,
          at: data.occurredAt,
        });
      }
    },
    "fulfillment.channel-package.write-back-retry-queued": async ({
      data,
      tenantId,
    }: {
      data: ChannelPackageWriteBackRetryQueuedPayload;
      tenantId: string;
    }) => {
      if (
        data.kind !== "tracking" ||
        data.providerKey !== "tcgplayer" ||
        !["USPS", "UPS", "FedEx"].includes(data.carrierName) ||
        !data.trackingIdentifier
      )
        return;
      const payload = {
        kind: "tracking-writeback" as const,
        version: 1 as const,
        connectionId: data.connectionId,
        packageId: data.packageId,
        recordId: data.recordId,
        externalOrderReference: data.externalOrderReference,
        providerKey: "tcgplayer" as const,
        carrier: data.carrierName as "USPS" | "UPS" | "FedEx",
        trackingIdentifier: data.trackingIdentifier,
        labelReference: data.labelReference,
        attemptKey: data.attemptKey,
        publicUrl: data.publicTrackingUrl ?? null,
        shippedMessage: null,
      };
      await enqueueTrackingWriteBack(db, {
        tenantId,
        sellerAccountId: data.sellerAccountId,
        payload,
        at: data.occurredAt,
      });
    },
  });
}
