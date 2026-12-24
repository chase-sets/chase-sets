import { createHash } from "node:crypto";
import {
  EVENT_STORE_MAX_PAYLOAD_BYTES,
  type PgQueryable,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type {
  ChannelOrderFulfillmentAcceptedInPartsPayload,
  ChannelOrderFulfillmentAcceptedPartPayload,
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentStatusChangedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import { hashChannelDesiredState } from "../../listing-composition/domain/canonical";

// Base64 makes four characters of three bytes. A KiB is left for the order's identity.
const partBytes = Math.floor((EVENT_STORE_MAX_PAYLOAD_BYTES - 1024) / 4) * 3;

/**
 * The events that report an accepted order. An order that fits one event is that event, unchanged.
 * A larger one is its bytes in parts and then the acceptance that completes them. Cutting bytes
 * rather than lines bounds every part, however long one card's title is.
 */
function acceptedEvents(payload: ChannelOrderFulfillmentAcceptedPayload) {
  const eventType = "channels.order-fulfillment-observation.accepted" as const;
  const bytes = Buffer.from(JSON.stringify(payload));
  if (bytes.length <= EVENT_STORE_MAX_PAYLOAD_BYTES) return [{ eventType, payload }];
  const { accountId, connectionId, providerKey, externalOrderReference } = payload;
  const identity = { accountId, connectionId, providerKey, externalOrderReference };
  const parts = Array.from({ length: Math.ceil(bytes.length / partBytes) }, (_, partIndex) => ({
    eventType: "channels.order-fulfillment-observation.accepted-part" as const,
    payload: {
      ...identity,
      partIndex,
      bytes: bytes.subarray(partIndex * partBytes, (partIndex + 1) * partBytes).toString("base64"),
    } satisfies ChannelOrderFulfillmentAcceptedPartPayload,
  }));
  const completed: ChannelOrderFulfillmentAcceptedInPartsPayload = {
    ...identity,
    partCount: parts.length,
    orderSha256: createHash("sha256").update(bytes).digest("hex"),
  };
  return [...parts, { eventType, payload: completed }];
}

/** Tells Fulfillment about one channel order, together with the rows that say so. */
export async function publishOrderFulfillment(
  db: PgQueryable,
  store: Pick<PostgresEventStore, "appendToStreamInTransaction">,
  event:
    | Readonly<{
        eventType: "channels.order-fulfillment-observation.accepted";
        payload: ChannelOrderFulfillmentAcceptedPayload;
      }>
    | Readonly<{
        eventType: "channels.order-fulfillment-observation.status-changed";
        payload: ChannelOrderFulfillmentStatusChangedPayload;
      }>,
) {
  const { accountId, connectionId, providerKey, externalOrderReference } = event.payload;
  const identity = { accountId, connectionId, providerKey, externalOrderReference };
  await store.appendToStreamInTransaction(db, {
    streamId: `channels.order-fulfillment-${hashChannelDesiredState(identity)}`,
    expectedVersion: "any",
    wakeSourceContextName: "channels",
    events:
      event.eventType === "channels.order-fulfillment-observation.accepted" ? acceptedEvents(event.payload) : [event],
    context: {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_channels_worker", forAccountId: accountId as never },
    },
  });
}
