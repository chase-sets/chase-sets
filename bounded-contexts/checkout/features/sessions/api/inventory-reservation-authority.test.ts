import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  createCheckoutBuyerReader,
  createCheckoutHoldReader,
  createCheckoutInventoryReservationAuthority,
} from "./inventory-reservation-authority";

const memory = vi.hoisted(() => ({ eventStore: null as unknown }));
vi.mock("@chase-sets/event-core-postgres", () => ({ createPostgresEventStore: () => memory.eventStore }));

const buyer: EventStoreContext = {
  tenantId: "tnt_synthetic",
  audit: { performedByUserId: "usr_synthetic", forAccountId: "acc_buyer" },
};
const input = {
  checkoutSessionId: "chk_synthetic",
  lineKey: "line_synthetic",
  inventoryItemId: "inv_synthetic",
  quantity: 1,
  context: buyer,
};

/** Opens the checkout and asks for one line, as a request for a single hold does. */
function answering(open: ReturnType<typeof createCheckoutInventoryReservationAuthority>) {
  return async (asked: typeof input & { operation?: "release" }) => (await (await open(asked))?.(asked)) ?? null;
}

describe("issue-7169-c1-boundary-recovery: trusted Checkout owner", () => {
  it("retains private seller authority after cancellation without permitting another create", async () => {
    const { eventStore } = createInMemoryEventStore();
    memory.eventStore = eventStore;
    await eventStore.appendToStream({
      streamId: "checkout.session-chk_synthetic",
      expectedVersion: "no_stream",
      context: buyer,
      events: [
        {
          eventType: "checkout.session.started",
          payload: {
            sessionId: "chk_synthetic",
            buyerAccountId: "acc_buyer",
            sourceType: "buy-now",
            optimizationGoal: "lowest-total",
            fulfillmentPreviewRevision: null,
            fulfillmentPreviewSnapshot: null,
            cartReadinessSnapshot: null,
            splitGroupHandoff: null,
            shippingOption: "standard",
            lines: [],
            createdAt: "2026-10-13T00:00:00Z",
          },
        },
        {
          eventType: "checkout.session.reservations-recorded",
          payload: {
            sessionId: "chk_synthetic",
            reservations: [
              {
                holdId: "hld_synthetic",
                lineKey: "line_synthetic",
                sellerAccountId: "acc_seller",
                inventoryItemId: "inv_synthetic",
                quantity: 1,
                expiresAt: "2026-10-13T00:15:00Z",
                extensionCount: 0,
                status: "active",
              },
            ],
            recordedAt: "2026-10-13T00:00:00Z",
          },
        },
        {
          eventType: "checkout.session.cancelled",
          payload: {
            sessionId: "chk_synthetic",
            cancelledAt: "2026-10-13T00:01:00Z",
            releasedReservationIds: ["hld_synthetic"],
          },
        },
      ],
    });
    const unexpected = async () => {
      throw new Error("Unexpected DB call");
    };
    const pool: PgTransactionalPool = { query: unexpected, connect: unexpected };
    // A second line of the same request reads only what is new.
    const reads = vi.spyOn(eventStore, "readStream");
    const open = await createCheckoutInventoryReservationAuthority(pool)(input);
    expect(await open!({ ...input, operation: "release" })).toMatchObject({ canMutate: true });
    expect(await open!(input)).toMatchObject({ canMutate: false });
    expect(reads.mock.calls.map(([read]) => read.fromVersion)).toEqual([1, 4]);
    const authority = answering(createCheckoutInventoryReservationAuthority(pool));
    expect(await authority(input)).toEqual({ accountId: "acc_seller", canMutate: false });
    expect(await authority({ ...input, operation: "release" })).toEqual({ accountId: "acc_seller", canMutate: true });
    expect(await authority({ ...input, quantity: 2 })).toBeNull();
    expect(
      await authority({ ...input, context: { ...buyer, audit: { ...buyer.audit, forAccountId: "acc_foreign" } } }),
    ).toBeNull();
    expect(await authority({ ...input, context: { ...buyer, tenantId: "tnt_foreign" } })).toBeNull();
  });
});

it("lets no further line be held once the checkout was cancelled meanwhile", async () => {
  const { eventStore } = createInMemoryEventStore();
  memory.eventStore = eventStore;
  const hold = {
    holdId: "hld_synthetic",
    lineKey: "line_synthetic",
    sellerAccountId: "acc_seller",
    inventoryItemId: "inv_synthetic",
    quantity: 1,
    expiresAt: "2026-10-13T00:15:00Z",
    extensionCount: 0,
    status: "active",
  };
  const stream = { streamId: "checkout.session-chk_synthetic", context: buyer };
  await eventStore.appendToStream({
    ...stream,
    expectedVersion: "no_stream",
    events: [
      {
        eventType: "checkout.session.started",
        payload: {
          sessionId: "chk_synthetic",
          buyerAccountId: "acc_buyer",
          sourceType: "buy-now",
          optimizationGoal: "lowest-total",
          fulfillmentPreviewRevision: null,
          fulfillmentPreviewSnapshot: null,
          cartReadinessSnapshot: null,
          splitGroupHandoff: null,
          shippingOption: "standard",
          lines: [],
          createdAt: "2026-10-13T00:00:00Z",
        },
      },
      {
        eventType: "checkout.session.reservations-recorded",
        payload: { sessionId: "chk_synthetic", reservations: [hold], recordedAt: "2026-10-13T00:00:00Z" },
      },
    ],
  });
  const ask = (await createCheckoutInventoryReservationAuthority({} as PgTransactionalPool)(input))!;
  expect(await ask(input)).toEqual({ accountId: "acc_seller", canMutate: true });
  await eventStore.appendToStream({
    ...stream,
    expectedVersion: 2,
    events: [
      {
        eventType: "checkout.session.cancelled",
        payload: { sessionId: "chk_synthetic", cancelledAt: "2026-10-13T00:01:00Z", releasedReservationIds: [] },
      },
    ],
  });
  expect(await ask(input)).toEqual({ accountId: "acc_seller", canMutate: false });
});

it("lets a checkout hold an item once for all its preview lines, and not for a part of them", async () => {
  const { eventStore } = createInMemoryEventStore();
  memory.eventStore = eventStore;
  const line = {
    lineKey: "line_synthetic",
    sellerAccountId: "acc_seller",
    inventoryItemId: "inv_synthetic",
    quantity: 1,
  };
  await eventStore.appendToStream({
    streamId: "checkout.session-chk_synthetic",
    expectedVersion: "no_stream",
    context: buyer,
    events: [
      {
        eventType: "checkout.session.started",
        payload: {
          sessionId: "chk_synthetic",
          buyerAccountId: "acc_buyer",
          sourceType: "cart",
          optimizationGoal: "lowest-total",
          fulfillmentPreviewRevision: "preview_synthetic",
          fulfillmentPreviewSnapshot: { sellerGroups: [{ lines: [line, line] }] },
          cartReadinessSnapshot: null,
          splitGroupHandoff: null,
          shippingOption: "standard",
          lines: [],
          createdAt: "2026-10-13T00:00:00Z",
        },
      },
    ],
  });
  const authority = answering(createCheckoutInventoryReservationAuthority({} as PgTransactionalPool));
  expect(await authority({ ...input, quantity: 2 })).toEqual({ accountId: "acc_seller", canMutate: true });
  expect(await authority(input)).toBeNull();
});

describe("a checkout's own holds, as Ordering may count them", () => {
  const now = Date.parse("2026-10-13T00:05:00Z");
  const hold = {
    holdId: "hld_synthetic",
    lineKey: "line_synthetic",
    sellerAccountId: "acc_seller",
    inventoryItemId: "inv_synthetic",
    quantity: 1,
    expiresAt: "2026-10-13T00:15:00Z",
    extensionCount: 0,
    status: "active",
  };
  const own = { holdId: "hld_synthetic", sellerAccountId: "acc_seller", inventoryItemId: "inv_synthetic", quantity: 1 };
  const checkout = {
    checkoutSessionId: "chk_synthetic",
    buyerAccountId: "acc_buyer",
    sourceType: "cart-checkout" as const,
  };
  const pool = {} as PgTransactionalPool;

  async function session(
    sourceType: string,
    reservations: readonly (typeof hold)[],
    ...later: readonly { eventType: string; payload: Record<string, unknown> }[]
  ) {
    const { eventStore } = createInMemoryEventStore();
    memory.eventStore = eventStore;
    const recordedAt = "2026-10-13T00:00:00Z";
    await eventStore.appendToStream({
      streamId: "checkout.session-chk_synthetic",
      expectedVersion: "no_stream",
      context: buyer,
      events: [
        {
          eventType: "checkout.session.started",
          payload: {
            sessionId: "chk_synthetic",
            buyerAccountId: "acc_buyer",
            sourceType,
            optimizationGoal: "lowest-total",
            fulfillmentPreviewRevision: null,
            fulfillmentPreviewSnapshot: null,
            cartReadinessSnapshot: null,
            splitGroupHandoff: null,
            shippingOption: "standard",
            lines: [],
            createdAt: recordedAt,
          },
        },
        {
          eventType: "checkout.session.reservations-recorded",
          payload: { sessionId: "chk_synthetic", reservations: [...reservations], recordedAt },
        },
        ...(later as never[]),
      ],
    });
    return createCheckoutHoldReader(pool, () => now);
  }

  it("returns the buyer's active, unexpired holds for the session's own source", async () => {
    expect(await (await session("cart", [hold]))(checkout)).toEqual([own]);
    expect(await (await session("buy-now", [hold]))({ ...checkout, sourceType: "buy-now" })).toEqual([own]);
  });

  it("answers only for the checkout's own buyer, source and session", async () => {
    const read = await session("cart", [hold]);
    expect(await read({ ...checkout, buyerAccountId: "acc_foreign" })).toEqual([]);
    expect(await read({ ...checkout, sourceType: "buy-now" })).toEqual([]);
    expect(await read({ ...checkout, checkoutSessionId: "chk_unknown" })).toEqual([]);
    expect(await read({ ...checkout, checkoutSessionId: "" })).toEqual([]);
    expect(await (await session("offer-intent", [hold]))(checkout)).toEqual([]);
  });

  it("says whose checkout it is, whatever its source or state", async () => {
    const cancelled = {
      eventType: "checkout.session.cancelled",
      payload: { sessionId: "chk_synthetic", cancelledAt: "2026-10-13T00:01:00Z", releasedReservationIds: [] },
    };
    for (const later of [[], [cancelled]]) {
      await session("offer-intent", [], ...later);
      const buyerOf = createCheckoutBuyerReader(pool);
      expect(await buyerOf("chk_synthetic")).toBe("acc_buyer");
      expect(await buyerOf("chk_unknown")).toBeNull();
      expect(await buyerOf("")).toBeNull();
    }
  });

  it("leaves out expired, released and converted holds", async () => {
    const read = await session("cart", [
      { ...hold, holdId: "hld_expired", expiresAt: new Date(now).toISOString() },
      { ...hold, holdId: "hld_undated", expiresAt: "" },
      { ...hold, holdId: "hld_released", status: "released" },
      { ...hold, holdId: "hld_converted", status: "converted" },
      hold,
    ]);
    expect(await read(checkout)).toEqual([own]);
  });

  it("returns none once the session is cancelled or has its orders", async () => {
    // The cancellation names no hold, so only the session's own state can refuse it.
    const cancelled = {
      eventType: "checkout.session.cancelled",
      payload: { sessionId: "chk_synthetic", cancelledAt: "2026-10-13T00:01:00Z", releasedReservationIds: [] },
    };
    const ordered = {
      eventType: "checkout.session.orders-created",
      payload: { sessionId: "chk_synthetic", orderIds: ["ord_synthetic"], recordedAt: "2026-10-13T00:01:00Z" },
    };
    expect(await (await session("cart", [hold], cancelled))(checkout)).toEqual([]);
    expect(await (await session("cart", [hold], ordered))(checkout)).toEqual([]);
  });
});
