import { createHash } from "node:crypto";
import type {
  ChannelFulfillmentRecordCreatedPayload,
  ChannelFulfillmentRecordSnapshot,
} from "@chase-sets/event-core/public-event-payloads";
import type { EventRecordToStore, StoredEvent } from "@chase-sets/event-core/storage";
import { EVENT_STORE_MAX_PAYLOAD_BYTES } from "@chase-sets/event-core-postgres";

const createdType = "fulfillment.channel-fulfillment-record.created";
const partType = "fulfillment.channel-fulfillment-record.snapshot-part";

// Binary slicing bounds even a single very large field and never splits a UTF-8 character on decode.
// Leave a KiB for the fixed identity/part envelope after base64 expansion.
const partBytes = Math.floor((EVENT_STORE_MAX_PAYLOAD_BYTES - 1024) / 4) * 3;

export function creationEvents(snapshot: ChannelFulfillmentRecordSnapshot): readonly EventRecordToStore[] {
  const bytes = Buffer.from(JSON.stringify(snapshot));
  if (bytes.length <= EVENT_STORE_MAX_PAYLOAD_BYTES) return [{ eventType: createdType, payload: snapshot }];
  const { channelFulfillmentRecordId, sellerAccountId, createdAt } = snapshot;
  const events: EventRecordToStore[] = [];
  for (let offset = 0; offset < bytes.length; offset += partBytes) {
    events.push({
      eventType: partType,
      payload: {
        channelFulfillmentRecordId,
        partIndex: events.length,
        bytes: bytes.subarray(offset, offset + partBytes).toString("base64"),
      },
    });
  }
  const payload: ChannelFulfillmentRecordCreatedPayload = {
    channelFulfillmentRecordId,
    sellerAccountId,
    createdAt,
    partCount: events.length,
    snapshotSha256: createHash("sha256").update(bytes).digest("hex"),
  };
  return [...events, { eventType: createdType, payload }];
}

export function readChannelRecordSnapshot(history: readonly StoredEvent[]): StoredEvent["payload"] | undefined {
  const created = history.find((event) => event.eventType === createdType);
  if (!created) return undefined;
  const header = created.payload;
  if (
    history.some(
      (event, index) =>
        event.streamVersion !== index + 1 ||
        event.streamId !== created.streamId ||
        event.tenantId !== created.tenantId ||
        event.forAccountId !== header.sellerAccountId ||
        (event.streamVersion > created.streamVersion &&
          (event.eventType === partType || event.eventType === createdType)),
    )
  )
    return undefined;
  if (header.partCount === undefined) return created.streamVersion === 1 ? header : undefined;
  if (header.partCount !== created.streamVersion - 1 || header.partCount < 1) return undefined;
  const chunks: Buffer[] = [];
  for (const part of history.slice(0, header.partCount)) {
    if (
      part.eventType !== partType ||
      part.payload.channelFulfillmentRecordId !== header.channelFulfillmentRecordId ||
      part.payload.partIndex !== chunks.length ||
      typeof part.payload.bytes !== "string"
    )
      return undefined;
    chunks.push(Buffer.from(part.payload.bytes, "base64"));
  }
  const bytes = Buffer.concat(chunks);
  if (createHash("sha256").update(bytes).digest("hex") !== header.snapshotSha256) return undefined;
  const snapshot: StoredEvent["payload"] = JSON.parse(bytes.toString("utf8"));
  if (
    snapshot.channelFulfillmentRecordId !== header.channelFulfillmentRecordId ||
    snapshot.sellerAccountId !== header.sellerAccountId ||
    snapshot.createdAt !== header.createdAt
  )
    return undefined;
  return snapshot;
}
