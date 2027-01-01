import { isDeepStrictEqual } from "node:util";
import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import { toJsonValue, type JsonObject } from "@chase-sets/primitives/json";
import {
  assembleProductMeasurePublication,
  assertProductMeasurePublicationIdentity,
  productMeasurePublicationCompleted,
  productMeasurePublicationPartRecorded,
  ProductMeasurePublicationError,
  type ProductMeasureSnapshot,
} from "@chase-sets/product-measures";

// Below the event store's limit for this event, about 1,200 Products.
const publicationPayloadBudgetBytes = 1_000_000;
const resolvedEventType = "catalog.catalog-item.product-measures-resolved";

export type StoredMeasureEvent = Pick<StoredEvent, "streamId" | "streamVersion" | "eventType" | "payload">;

export class ProductMeasurePublicationTooLargeError extends Error {
  readonly code = "product_measure_publication_too_large";

  constructor(
    readonly catalogItemId: string,
    readonly payloadBytes: number,
  ) {
    super(`Product Measure Publication exceeds ${publicationPayloadBudgetBytes} bytes.`);
    this.name = "ProductMeasurePublicationTooLargeError";
  }
}

export async function readProductMeasureHistory(eventStore: EventStore, catalogItemId: string) {
  return readCompleteStream(eventStore, { streamId: productMeasuresStreamId(catalogItemId) });
}

/** Appends unless `history`, the item's whole stream, already ends in these products. */
export async function publishProductMeasures(
  eventStore: EventStore,
  catalogItemId: string,
  history: readonly StoredMeasureEvent[],
  products: readonly ProductMeasureSnapshot[],
  context: EventStoreContext,
): Promise<void> {
  if (await productMeasuresAreCurrent(history, catalogItemId, products)) return;

  const payload = publicationPayload(catalogItemId, products);
  const payloadBytes = Buffer.byteLength(JSON.stringify(payload), "utf8");
  if (payloadBytes > publicationPayloadBudgetBytes) {
    throw new ProductMeasurePublicationTooLargeError(catalogItemId, payloadBytes);
  }
  await eventStore.appendToStream({
    streamId: productMeasuresStreamId(catalogItemId),
    expectedVersion: history.at(-1)?.streamVersion ?? 0,
    context,
    events: [{ eventType: resolvedEventType, payload }],
  });
}

export function productMeasuresStreamId(catalogItemId: string): string {
  return `catalog.product-measures-${catalogItemId}`;
}

/** Whether the latest publication in `history` is complete and equals `products`, so nothing needs publishing. */
export async function productMeasuresAreCurrent(
  history: readonly StoredMeasureEvent[],
  catalogItemId: string,
  products: readonly ProductMeasureSnapshot[],
): Promise<boolean> {
  const current = await latestCompletePublication(history, catalogItemId);
  return current !== null && isDeepStrictEqual(current, publicationPayload(catalogItemId, products));
}

function publicationPayload(catalogItemId: string, products: readonly ProductMeasureSnapshot[]): JsonObject {
  return { catalogItemId, products: toJsonValue(products) };
}

async function latestCompletePublication(
  history: readonly StoredMeasureEvent[],
  catalogItemId: string,
): Promise<unknown> {
  const last = [...history]
    .reverse()
    .find((event) =>
      [resolvedEventType, productMeasurePublicationPartRecorded, productMeasurePublicationCompleted].includes(
        event.eventType,
      ),
    );
  if (!last || last.eventType === productMeasurePublicationPartRecorded) return null;
  try {
    assertProductMeasurePublicationIdentity({ ...last, data: last.payload }, catalogItemId);
    if (last.eventType === resolvedEventType) return last.payload;
    const partCount = last.payload.partCount;
    if (!Number.isSafeInteger(partCount) || Number(partCount) < 1) return null;
    const parts = history.filter(
      (event) =>
        event.streamVersion >= last.streamVersion - Number(partCount) && event.streamVersion < last.streamVersion,
    );
    if (parts.some((event) => event.eventType !== productMeasurePublicationPartRecorded)) return null;
    const products = await assembleProductMeasurePublication(
      { ...last, data: last.payload },
      parts.map((event) => ({ ...event, data: event.payload })),
    );
    if (last.payload.catalogItemId !== catalogItemId) return null;
    return { catalogItemId, products };
  } catch (error) {
    if (error instanceof ProductMeasurePublicationError) return null;
    throw error;
  }
}
