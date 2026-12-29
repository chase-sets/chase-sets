import type {
  ChannelPackageDispatchedPayload,
  ChannelPackageWriteBackRetryQueuedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { defineProjectorHandlers } from "@chase-sets/event-core/projector";
import type { FulfillmentEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { ebayCarriers, ebayShippedLines, type EbayCarrier } from "../../ebay-orders/domain/shipped";
import { queueEbayShipment } from "../../ebay-orders/read-model/shipped";
import { enqueueTrackingWriteBack } from "../api/tracking-writeback";
import { defaultShippedMessageTemplate, renderShippedMessage } from "../domain/shipped-message";

/** Enqueues telling its channel about each order in a dispatched package: eBay is told from here, TCGplayer by the seller's extension. */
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
      if (data.providerMode !== "production") return;
      const carrier =
        data.carrierName && ebayCarriers.includes(data.carrierName as EbayCarrier)
          ? (data.carrierName as EbayCarrier)
          : null;
      for (const member of data.members) {
        if (member.state !== "pending" || !member.connectionId) continue;
        if (member.providerKey === "ebay" && member.kind === "tracking" && carrier && data.trackingIdentifier)
          await queueEbayShipment(db, {
            tenantId,
            accountId: data.sellerAccountId,
            connectionId: member.connectionId,
            packageId: data.packageId,
            recordId: member.recordId,
            orderId: member.externalOrderReference,
            labelReference: data.labelReference,
            attemptKey: member.attemptKey,
            carrier,
            trackingNumber: data.trackingIdentifier,
            shippedAt: data.occurredAt,
            lines: ebayShippedLines(member.externalOrderReference, member.lines),
          });
        if (member.providerKey !== "tcgplayer") continue;
        if (member.kind === "shipped-no-tracking") {
          await enqueueTrackingWriteBack(db, {
            tenantId,
            sellerAccountId: data.sellerAccountId,
            payload: {
              kind: "ship-without-tracking",
              version: 2,
              connectionId: member.connectionId,
              packageId: data.packageId,
              recordId: member.recordId,
              externalOrderReference: member.externalOrderReference,
              providerKey: "tcgplayer",
              labelReference: data.labelReference,
              attemptKey: member.attemptKey,
              publicUrl: data.publicTrackingUrl ?? null,
              shippedMessage: await renderTrackingWriteBackShippedMessage(
                db,
                member.connectionId,
                member.externalOrderReference,
                data.publicTrackingUrl ?? null,
              ),
            },
            at: data.occurredAt,
          });
          continue;
        }
        if (!carrier || !data.trackingIdentifier) continue;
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
          shippedMessage: await renderTrackingWriteBackShippedMessage(
            db,
            member.connectionId,
            member.externalOrderReference,
            data.publicTrackingUrl ?? null,
          ),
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
      if (data.kind === "shipped-no-tracking") {
        await enqueueTrackingWriteBack(db, {
          tenantId,
          sellerAccountId: data.sellerAccountId,
          payload: {
            kind: "ship-without-tracking",
            version: 2,
            connectionId: data.connectionId,
            packageId: data.packageId,
            recordId: data.recordId,
            externalOrderReference: data.externalOrderReference,
            providerKey: "tcgplayer",
            labelReference: data.labelReference,
            attemptKey: data.attemptKey,
            publicUrl: data.publicTrackingUrl ?? null,
            shippedMessage: await renderTrackingWriteBackShippedMessage(
              db,
              data.connectionId,
              data.externalOrderReference,
              data.publicTrackingUrl ?? null,
            ),
          },
          at: data.occurredAt,
        });
        return;
      }
      if (!data.carrierName || !ebayCarriers.includes(data.carrierName as EbayCarrier) || !data.trackingIdentifier)
        return;
      const carrier = data.carrierName as EbayCarrier;
      if (data.providerKey === "ebay") {
        await queueEbayShipment(db, {
          tenantId,
          accountId: data.sellerAccountId,
          connectionId: data.connectionId,
          packageId: data.packageId,
          recordId: data.recordId,
          orderId: data.externalOrderReference,
          labelReference: data.labelReference,
          attemptKey: data.attemptKey,
          carrier,
          trackingNumber: data.trackingIdentifier,
          shippedAt: data.occurredAt,
        });
        return;
      }
      if (data.providerKey !== "tcgplayer") return;
      const payload = {
        kind: "tracking-writeback" as const,
        version: 1 as const,
        connectionId: data.connectionId,
        packageId: data.packageId,
        recordId: data.recordId,
        externalOrderReference: data.externalOrderReference,
        providerKey: "tcgplayer" as const,
        carrier,
        trackingIdentifier: data.trackingIdentifier,
        labelReference: data.labelReference,
        attemptKey: data.attemptKey,
        publicUrl: data.publicTrackingUrl ?? null,
        shippedMessage: await renderTrackingWriteBackShippedMessage(
          db,
          data.connectionId,
          data.externalOrderReference,
          data.publicTrackingUrl ?? null,
        ),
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

export async function renderTrackingWriteBackShippedMessage(
  db: PgQueryable,
  connectionId: string,
  externalOrderReference: string,
  publicUrl: string | null,
): Promise<string | null> {
  await db.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('tracking-writeback-message:' || $1 || ':' || $2, 0))",
    [connectionId, externalOrderReference],
  );
  const sent = await db.query(
    `SELECT 1 FROM channel_tracking_writeback_operations
      WHERE connection_id=$1 AND external_order_reference=$2
        AND payload->>'shippedMessage' IS NOT NULL
        AND NOT (status='failed' AND outcome->>'kind'='rejected')
      LIMIT 1`,
    [connectionId, externalOrderReference],
  );
  if (sent.rows[0]) return null;
  const result = await db.query<{ enabled: boolean; template: string }>(
    `SELECT enabled,template FROM channels_connection_shipped_message_settings WHERE connection_id=$1`,
    [connectionId],
  );
  const row = result.rows[0];
  try {
    return renderShippedMessage(
      {
        enabled: row?.enabled ?? true,
        template: row?.template ?? defaultShippedMessageTemplate,
      },
      publicUrl,
    ).message;
  } catch {
    return null;
  }
}
