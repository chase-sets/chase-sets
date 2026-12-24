import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { EVENT_STORE_MAX_PAYLOAD_BYTES, type PostgresEventStore } from "@chase-sets/event-core-postgres";
import type { ChannelOrderFulfillmentAcceptedPayload } from "@chase-sets/event-core/public-event-payloads";
import { tcgplayerSaleKey } from "../../tcgplayer-orders/domain/contracts";
import { publishOrderFulfillment } from "../api/publish";
import { fulfillmentFixture } from "./fixtures";

const acceptedType = "channels.order-fulfillment-observation.accepted";
const partType = "channels.order-fulfillment-observation.accepted-part";
const identity = {
  accountId: "account-1",
  connectionId: "connection-1",
  providerKey: "tcgplayer",
  externalOrderReference: "synthetic-order",
};

/** Names as short as these leave room for 161 lines in one event; real ones leave room for fewer. */
function order(count: number, title: (index: number) => string = () => "Card 1") {
  const observation = fulfillmentFixture();
  const { quantity, unitPriceAmount } = observation.lines[0]!;
  return {
    ...identity,
    status: "active",
    orderedAt: observation.orderedAt,
    acceptedAt: "2026-09-12T17:00:00.000Z",
    shippingOption: "expedited",
    shipTo: null,
    lines: Array.from({ length: count }, (_, index) => {
      const sold = { productId: String(index + 100), skuId: String(index + 100), quantity, unitPriceAmount };
      return {
        saleKey: tcgplayerSaleKey("account-1", "connection-1", identity.externalOrderReference, sold),
        inventoryItemId: "item-1",
        storageLocationId: "loc-1",
        catalogItemId: "catalog-1",
        productId: "catalog-1::raw",
        itemTitle: title(index),
        quantity,
        unitPriceAmount,
      };
    }),
    productAmount: (20 * count).toFixed(2),
    shippingAmount: observation.shippingAmount,
    currencyCode: "USD",
  } satisfies ChannelOrderFulfillmentAcceptedPayload;
}
const size = (payload: unknown) => Buffer.byteLength(JSON.stringify(payload));
const linesThatFit = () => {
  let count = 1;
  while (size(order(count + 1)) <= EVENT_STORE_MAX_PAYLOAD_BYTES) count += 1;
  return count;
};

async function publish(payload: ChannelOrderFulfillmentAcceptedPayload) {
  const appendToStreamInTransaction = vi.fn<PostgresEventStore["appendToStreamInTransaction"]>();
  await publishOrderFulfillment(
    { query: vi.fn() },
    { appendToStreamInTransaction },
    { eventType: acceptedType, payload },
  );
  // Everything an order needs is one append, so its parts are never visible without the acceptance.
  expect(appendToStreamInTransaction).toHaveBeenCalledOnce();
  return appendToStreamInTransaction.mock.calls[0]![1];
}

describe("publishing an accepted channel order", () => {
  it("measures the boundary at 161 and 162 ordinary lines", () => {
    expect(linesThatFit()).toBe(161);
  });

  it.each([1, 161])("reports an order of %i lines as the one event it has always been", async (count) => {
    const payload = order(count);
    const { events, expectedVersion, streamId } = await publish(payload);
    expect(events).toEqual([{ eventType: acceptedType, payload }]);
    expect(events[0]!.payload).toBe(payload);
    expect(expectedVersion).toBe("any");
    expect(streamId).toMatch(/^channels\.order-fulfillment-[0-9a-f]{64}$/);
  });

  it.each([
    ["one line too many", order(162)],
    ["500 lines", order(500)],
    ["500 long multi-byte titles", order(500, (index) => `${"雪".repeat(400)} 🎴 ${index}`)],
    ["one title larger than an event", order(1, () => "🎴".repeat(40_000))],
  ])("reports an order with %s in bounded parts and then the acceptance that completes them", async (_, payload) => {
    expect(size(payload)).toBeGreaterThan(EVENT_STORE_MAX_PAYLOAD_BYTES);
    const { events, streamId } = await publish(payload);
    expect(streamId).toBe((await publish(order(1))).streamId);
    for (const event of events) expect(size(event.payload)).toBeLessThanOrEqual(EVENT_STORE_MAX_PAYLOAD_BYTES);
    const parts = events.slice(0, -1);
    expect(parts.map((part) => part.eventType)).toEqual(parts.map(() => partType));
    expect(parts.map((part) => part.payload)).toEqual(
      parts.map((_, partIndex) => ({ ...identity, partIndex, bytes: expect.any(String) })),
    );
    const bytes = Buffer.concat(parts.map((part) => Buffer.from(part.payload.bytes as string, "base64")));
    expect(JSON.parse(bytes.toString("utf8"))).toEqual(payload);
    expect(events.at(-1)).toEqual({
      eventType: acceptedType,
      payload: {
        ...identity,
        partCount: parts.length,
        orderSha256: createHash("sha256").update(bytes).digest("hex"),
      },
    });
    expect((await publish(payload)).events).toEqual(events);
  });

  it("leaves room for the longest identity an order can have", async () => {
    const externalOrderReference = "雪".repeat(128);
    const { events } = await publish({ ...order(500), externalOrderReference });
    expect(events.length).toBeGreaterThan(2);
    for (const event of events) expect(size(event.payload)).toBeLessThanOrEqual(EVENT_STORE_MAX_PAYLOAD_BYTES);
  });
});
