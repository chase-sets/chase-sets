import { createHash } from "node:crypto";
import type {
  ChannelPackageDispatchedPayload,
  ChannelPackageWriteBackRetryQueuedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { defineProjectorHandlers } from "@chase-sets/event-core/projector";
import type { FulfillmentEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { canonicalJson } from "../domain/validation";
import { trackingWriteBackOperationKind } from "../domain/tracking-writeback-codec";

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}
function operationId(connectionId: string, attemptKey: string): string {
  return `ctw_${createHash("sha256").update(`${trackingWriteBackOperationKind}\0${connectionId}\0${attemptKey}`, "utf8").digest("hex").slice(0, 40)}`;
}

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
        if (member.kind !== "tracking" || !member.connectionId || member.providerKey !== "tcgplayer") continue;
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
          publicUrl: null,
          shippedMessage: null,
        };
        await db.query(
          `INSERT INTO channel_tracking_writeback_operations
            (operation_id,connection_id,tenant_id,seller_account_id,package_id,record_id,external_order_reference,operation_kind,payload,payload_digest,status,revision,enqueued_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,'pending',1,$11)
           ON CONFLICT (operation_id) DO NOTHING`,
          [
            operationId(member.connectionId, member.attemptKey),
            member.connectionId,
            tenantId,
            data.sellerAccountId,
            data.packageId,
            member.recordId,
            member.externalOrderReference,
            trackingWriteBackOperationKind,
            JSON.stringify(payload),
            digest(payload),
            data.occurredAt,
          ],
        );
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
        publicUrl: null,
        shippedMessage: null,
      };
      await db.query(
        `INSERT INTO channel_tracking_writeback_operations
          (operation_id,connection_id,tenant_id,seller_account_id,package_id,record_id,external_order_reference,operation_kind,payload,payload_digest,status,revision,enqueued_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,'pending',1,$11)
         ON CONFLICT (operation_id) DO NOTHING`,
        [
          operationId(data.connectionId, data.attemptKey),
          data.connectionId,
          tenantId,
          data.sellerAccountId,
          data.packageId,
          data.recordId,
          data.externalOrderReference,
          trackingWriteBackOperationKind,
          JSON.stringify(payload),
          digest(payload),
          data.occurredAt,
        ],
      );
    },
  });
}
