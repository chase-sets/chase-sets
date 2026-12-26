import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, ReadAllInput, ReadStreamInput, StoredEvent } from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import type { AccountId, EventId, TenantId, UserId } from "@chase-sets/primitives/typed-ids";
import {
  createInventoryHoldRuntime,
  InventoryHoldPlacementError,
  withInventorySystemHoldReleaseAuthority,
} from "./runtime";
import type { InventoryHoldId } from "../../../support/runtime-support/common";

const context = {
  tenantId: "tnt_test" as TenantId,
  audit: {
    performedByUserId: "usr_test" as UserId,
    forAccountId: "acc_seller" as AccountId,
  },
};

function createInventoryDb(
  options: Readonly<{
    itemRows?: Record<string, unknown>[];
    aggregateHoldRows?: Record<string, unknown>[];
    holdRows?: Record<string, unknown>[];
    holdStreamRows?: Record<string, unknown>[];
  }> = {},
) {
  const itemRows = options.itemRows ?? [
    {
      item_id: "inv_1",
      account_id: "acc_seller",
      catalog_catalog_item_id: "cat_1",
      product_id: "prod_1",
      selected_options: [],
      graded_card: null,
      storage_location_id: "loc_1",
      storage_location_name: "Main",
      ship_from_code: "CHI",
      ship_from_address: {
        name: "Seller",
        line1: "1 Test St",
        city: "Chicago",
        state: "IL",
        postalCode: "60601",
        country: "US",
      },
      total_quantity: 1,
      held_quantity: 0,
      available_quantity: 1,
      acquisition_cost_amount: null,
      acquisition_cost_currency_code: null,
      created_at: "2026-06-24T00:00:00.000Z",
      updated_at: "2026-06-24T00:00:00.000Z",
    },
  ];
  const aggregateHoldRows = options.aggregateHoldRows ?? [];
  const holdRows = options.holdRows ?? [];
  const holdStreamRows = options.holdStreamRows ?? [];

  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes("WITH candidates AS") && holdStreamRows.length > 0) {
        return { rows: holdStreamRows };
      }

      if (sql.includes("FROM inventory_items AS item")) {
        return {
          rows: itemRows,
        };
      }

      if (sql.includes("FROM event_store_events")) {
        return { rows: aggregateHoldRows };
      }

      if (sql.includes("FROM inventory_holds")) {
        return { rows: holdRows };
      }

      if (sql.includes("to_regclass('public.inventory_catalog_items')")) {
        return { rows: [{ table_name: null }] };
      }

      return { rows: [] };
    }),
  };
}

async function seedInventoryItem(eventStore: EventStore) {
  await eventStore.appendToStream({
    streamId: "inventory.item-inv_1",
    expectedVersion: "no_stream",
    events: [
      {
        eventType: "inventory.item.created",
        payload: {
          itemId: "inv_1",
          accountId: "acc_seller",
          catalogItemId: "cat_1",
          productId: "prod_1",
          selectedOptions: [],
          gradedCard: null,
          storageLocationId: "loc_1",
          totalQuantity: 1,
          acquisitionCostAmount: null,
        },
      },
    ],
    context,
  });
}

describe("inventory hold runtime", () => {
  it("issue-9598 plans a hold from the loaded item version and conflicts after a concurrent stock append", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    await seedInventoryItem(eventStore);
    let itemReads = 0;
    const interleavedStore: EventStore = {
      ...eventStore,
      readStream: async (input) => {
        if (input.streamId === "inventory.item-inv_1" && ++itemReads === 2) {
          await eventStore.appendToStream({
            streamId: input.streamId,
            expectedVersion: 1,
            context,
            events: [
              {
                eventType: "inventory.item.adjusted",
                payload: { itemId: "inv_1", quantityDelta: 3, reason: "Concurrent intake" },
              },
            ],
          });
        }
        return eventStore.readStream(input);
      },
    };
    const services = createInventoryHoldRuntime({
      eventStore: interleavedStore,
      db: createInventoryDb(),
      checkpointStore: {} as never,
    });
    const plan = await services.planCreateHold(
      {
        holdId: "hld_stale" as InventoryHoldId,
        accountId: "acc_seller" as AccountId,
        itemId: "inv_1",
        quantity: 1,
        reason: "Manual hold",
        purpose: "manual",
        sourceRef: null,
      },
      context,
    );
    expect(itemReads).toBe(2);
    expect(plan.kind).toBe("append");
    if (plan.kind !== "append") throw new Error("Expected a new hold plan");
    expect(plan.appends[0]).toMatchObject({ streamId: "inventory.item-inv_1", expectedVersion: 1 });
    await expect(eventStore.appendToStreams!(plan.appends)).rejects.toMatchObject({ code: "concurrency_conflict" });
    expect(readAllEvents().filter((event) => event.eventType === "inventory.hold.placed")).toHaveLength(0);
    expect(
      readAllEvents().filter((event) => event.eventType === "inventory.item.stock-authority-claimed"),
    ).toHaveLength(0);
  });

  it("delegates checkout lookup with the session filter and retains account-scoped lookup", async () => {
    const { eventStore } = createInMemoryEventStore();
    const db = createInventoryDb({ holdRows: [{ hold_id: "hld_1", account_id: "acc_seller" }] });
    const services = createInventoryHoldRuntime({ eventStore, db, checkpointStore: {} as never });
    expect(await services.getCheckoutHold("hld_1", "chk_own")).toMatchObject({ account_id: "acc_seller" });
    expect(db.query).toHaveBeenLastCalledWith(expect.stringContaining("AND source_ref->>'checkoutSessionId' = $2"), [
      "hld_1",
      "chk_own",
    ]);
    expect(db.query).toHaveBeenLastCalledWith(expect.stringContaining("AND purpose = 'checkout'"), expect.anything());
    await services.getHold("hld_1", "acc_seller");
    expect(db.query).toHaveBeenLastCalledWith(expect.stringContaining("AND account_id = $2"), ["hld_1", "acc_seller"]);
    const empty = createInventoryHoldRuntime({ eventStore, db: createInventoryDb(), checkpointStore: {} as never });
    expect(await empty.getCheckoutHold("hld_1", "chk_foreign")).toBeNull();
    expect(await empty.getHold("hld_1", "acc_foreign")).toBeNull();
  });

  it("reuses a matching stable hold id without appending a duplicate hold", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    await seedInventoryItem(eventStore);
    const db = createInventoryDb();
    const services = createInventoryHoldRuntime({
      eventStore,
      checkpointStore: {} as never,
      db,
    });
    const params = {
      holdId: "hld_order_reservation_rsv_1" as InventoryHoldId,
      accountId: "acc_seller" as AccountId,
      itemId: "inv_1",
      quantity: 1,
      reason: "Ordering commitment",
      notes: null,
      purpose: "order",
      sourceRef: {
        orderId: "ord_1",
        reservationRequestId: "rsv_1",
      },
      expiresAt: null,
    } as const;

    await services.createHold(params, context);
    await services.createHold(params, context);

    expect(readAllEvents().filter((event) => event.eventType === "inventory.hold.placed")).toHaveLength(1);
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it("places holds from authoritative item and hold streams", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    await seedInventoryItem(eventStore);
    const db = createInventoryDb({
      itemRows: [
        {
          item_id: "inv_1",
          account_id: "acc_seller",
          total_quantity: 1,
          held_quantity: 0,
          available_quantity: 1,
        },
      ],
    });
    const services = createInventoryHoldRuntime({
      eventStore,
      checkpointStore: {} as never,
      db,
    });

    await services.createHold(
      {
        holdId: "hld_order_reservation_rsv_1" as InventoryHoldId,
        accountId: "acc_seller" as AccountId,
        itemId: "inv_1",
        quantity: 1,
        reason: "Ordering commitment",
        notes: null,
        purpose: "order",
        sourceRef: {
          orderId: "ord_1",
          reservationRequestId: "rsv_1",
        },
        expiresAt: null,
      },
      context,
    );

    const stockQuery = String(db.query.mock.calls[0]?.[0] ?? "");
    expect(stockQuery).toContain("FROM event_store_events");
    expect(stockQuery).toContain("stream_category = 'inventory.hold'");
    expect(readAllEvents().filter((event) => event.eventType === "inventory.hold.placed")).toHaveLength(1);
  });

  it("atomically consumes an order hold with one paired stock adjustment", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    await seedInventoryItem(eventStore);
    const services = createInventoryHoldRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: createInventoryDb({
        holdRows: [
          {
            hold_id: "hld_consume_atomic",
            account_id: "acc_seller",
            item_id: "inv_1",
            quantity: 1,
            status: "active",
            purpose: "order",
          },
        ],
        holdStreamRows: [{ stream_id: "inventory.hold-hld_consume_atomic", total: "1", current_version: "1" }],
      }),
    });
    const holdId = "hld_consume_atomic" as InventoryHoldId;
    await eventStore.appendToStream({
      streamId: `inventory.hold-${holdId}`,
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "inventory.hold.placed",
          payload: {
            holdId,
            accountId: "acc_seller",
            itemId: "inv_1",
            quantity: 1,
            reason: "Ordering commitment",
            notes: null,
            purpose: "order",
            sourceRef: { orderId: "ord_1", reservationRequestId: "rsv_1" },
            expiresAt: null,
          },
        },
      ],
    });
    const result = await services.commandHandler({
      streamId: `inventory.hold-${holdId}`,
      command: {
        type: "ConsumeInventoryHold",
        consumedAt: "2026-07-06T01:00:00.000Z",
        consumptionReason: " dispatch ",
      },
      context,
    });
    const events = readAllEvents();
    const consumed = events.find((event) => event.eventType === "inventory.hold.consumed");
    const adjusted = events.find((event) => event.eventType === "inventory.item.adjusted");
    expect(result.newEvents).toHaveLength(1);
    expect(consumed).toMatchObject({ payload: { consumptionReason: "dispatch" } });
    expect(adjusted).toMatchObject({ payload: { quantityDelta: -1, reasonCode: "sale-consumed" } });
    expect(consumed?.metadata).toMatchObject({
      inventoryConsumptionPair: { pairedStreamId: adjusted?.streamId, pairedStreamVersion: adjusted?.streamVersion },
    });
    expect(adjusted?.metadata).toMatchObject({
      inventoryConsumptionPair: { pairedStreamId: consumed?.streamId, pairedStreamVersion: consumed?.streamVersion },
    });
  });

  it("refuses a consumed hold command with a stale expected version", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    await seedInventoryItem(eventStore);
    const services = createInventoryHoldRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: createInventoryDb({
        holdRows: [
          {
            hold_id: "hld_consume_stale",
            account_id: "acc_seller",
            item_id: "inv_1",
            quantity: 1,
            status: "active",
            purpose: "order",
          },
        ],
        holdStreamRows: [{ stream_id: "inventory.hold-hld_consume_stale", total: "1", current_version: "1" }],
      }),
    });
    const holdId = "hld_consume_stale" as InventoryHoldId;
    await eventStore.appendToStream({
      streamId: `inventory.hold-${holdId}`,
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "inventory.hold.placed",
          payload: {
            holdId,
            accountId: "acc_seller",
            itemId: "inv_1",
            quantity: 1,
            reason: "Ordering commitment",
            notes: null,
            purpose: "order",
            sourceRef: { orderId: "ord_stale", reservationRequestId: "rsv_stale" },
            expiresAt: null,
          },
        },
      ],
    });
    await expect(
      services.commandHandler({
        streamId: `inventory.hold-${holdId}`,
        expectedVersion: 0,
        command: {
          type: "ConsumeInventoryHold",
          consumedAt: "2026-07-06T01:00:00.000Z",
          consumptionReason: "dispatch",
        },
        context,
      }),
    ).rejects.toThrow("Consumed inventory hold version is stale");
    expect(readAllEvents().filter((event) => event.eventType === "inventory.hold.consumed")).toHaveLength(0);
  });

  it("reports missing item aggregates with a typed hold placement failure", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const services = createInventoryHoldRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: createInventoryDb({ itemRows: [] }),
    });

    await expect(
      services.createHold(
        {
          holdId: "hld_order_reservation_rsv_1" as InventoryHoldId,
          accountId: "acc_seller" as AccountId,
          itemId: "inv_1",
          quantity: 1,
          reason: "Ordering commitment",
          notes: null,
          purpose: "order",
          sourceRef: {
            orderId: "ord_1",
            reservationRequestId: "rsv_1",
          },
          expiresAt: null,
        },
        context,
      ),
    ).rejects.toMatchObject({
      kind: "inventory-item-missing",
      name: "InventoryHoldPlacementError",
    } satisfies Partial<InventoryHoldPlacementError>);
    expect(readAllEvents()).toHaveLength(0);
  });

  it("places holds from aggregate stock when the stock row has not projected", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    await eventStore.appendToStream({
      streamId: "inventory.item-inv_1",
      expectedVersion: "no_stream",
      events: [
        {
          eventType: "inventory.item.created",
          payload: {
            itemId: "inv_1",
            accountId: "acc_seller",
            catalogItemId: "cat_1",
            productId: "prod_1",
            selectedOptions: [],
            gradedCard: null,
            storageLocationId: "loc_1",
            totalQuantity: 1,
            acquisitionCostAmount: null,
          },
        },
      ],
      context,
    });
    const services = createInventoryHoldRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: createInventoryDb({ itemRows: [] }),
    });

    await expect(
      services.createHold(
        {
          holdId: "hld_order_reservation_rsv_1" as InventoryHoldId,
          accountId: "acc_seller" as AccountId,
          itemId: "inv_1",
          quantity: 1,
          reason: "Ordering commitment",
          notes: null,
          purpose: "order",
          sourceRef: {
            orderId: "ord_1",
            reservationRequestId: "rsv_1",
          },
          expiresAt: null,
        },
        context,
      ),
    ).resolves.toMatchObject({
      holdId: "hld_order_reservation_rsv_1",
    });
    expect(readAllEvents().filter((event) => event.eventType === "inventory.hold.placed")).toHaveLength(1);
  });

  it("counts targeted aggregate active holds before placing a fallback stock hold", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    await eventStore.appendToStream({
      streamId: "inventory.item-inv_1",
      expectedVersion: "no_stream",
      events: [
        {
          eventType: "inventory.item.created",
          payload: {
            itemId: "inv_1",
            accountId: "acc_seller",
            catalogItemId: "cat_1",
            productId: "prod_1",
            selectedOptions: [],
            gradedCard: null,
            storageLocationId: "loc_1",
            totalQuantity: 1,
            acquisitionCostAmount: null,
          },
        },
      ],
      context,
    });
    const db = createInventoryDb({
      itemRows: [],
      aggregateHoldRows: [
        {
          stream_id: "inventory.hold-hld_existing",
          total: "1",
          current_version: "1",
        },
      ],
    });
    await eventStore.appendToStream({
      streamId: "inventory.hold-hld_existing",
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "inventory.hold.placed",
          payload: {
            holdId: "hld_existing",
            accountId: "acc_seller",
            itemId: "inv_1",
            quantity: 1,
            reason: "Existing manual hold",
            notes: null,
            purpose: "manual",
            sourceRef: null,
            expiresAt: null,
          },
        },
      ],
    });
    const services = createInventoryHoldRuntime({
      eventStore,
      checkpointStore: {} as never,
      db,
    });

    await expect(
      services.createHold(
        {
          holdId: "hld_order_reservation_rsv_1" as InventoryHoldId,
          accountId: "acc_seller" as AccountId,
          itemId: "inv_1",
          quantity: 1,
          reason: "Ordering commitment",
          notes: null,
          purpose: "order",
          sourceRef: {
            orderId: "ord_1",
            reservationRequestId: "rsv_1",
          },
          expiresAt: null,
        },
        context,
      ),
    ).rejects.toMatchObject({
      kind: "insufficient-available-quantity",
      name: "InventoryHoldPlacementError",
    } satisfies Partial<InventoryHoldPlacementError>);
    const aggregateHoldQuery = String(
      db.query.mock.calls.find((call) => String(call[0]).includes("FROM event_store_events"))?.[0] ?? "",
    );
    expect(aggregateHoldQuery).toContain("stream_category = 'inventory.hold'");
    expect(aggregateHoldQuery).toContain("payload ->> 'accountId' = $2");
    expect(aggregateHoldQuery).toContain("payload ->> 'itemId' = $3");
    expect(
      readAllEvents()
        .filter((event) => event.eventType === "inventory.hold.placed")
        .map((event) => event.payload.holdId),
    ).toEqual(["hld_existing"]);
  });

  it("blocks seller release of order holds while system workflows release them with audit context", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const holdRow = {
      hold_id: "hld_order_reservation_rsv_1",
      account_id: "acc_seller",
      item_id: "inv_1",
      quantity: 1,
      reason: "Ordering commitment",
      notes: null,
      purpose: "order",
      source_ref: {
        orderId: "ord_1",
        reservationRequestId: "rsv_1",
      },
      expires_at: null,
      status: "active",
      created_at: "2026-06-24T00:00:00.000Z",
      updated_at: "2026-06-24T00:00:00.000Z",
      released_at: null,
      release_reason: null,
    };
    const services = createInventoryHoldRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: createInventoryDb({ holdRows: [holdRow] }),
    });
    await eventStore.appendToStream({
      streamId: "inventory.hold-hld_order_reservation_rsv_1",
      expectedVersion: "no_stream",
      events: [
        {
          eventType: "inventory.hold.placed",
          payload: {
            holdId: "hld_order_reservation_rsv_1",
            accountId: "acc_seller",
            itemId: "inv_1",
            quantity: 1,
            reason: "Ordering commitment",
            notes: null,
            purpose: "order",
            sourceRef: {
              orderId: "ord_1",
              reservationRequestId: "rsv_1",
            },
            expiresAt: null,
          },
        },
      ],
      context,
    });

    await expect(
      services.releaseHold(
        {
          accountId: "acc_seller",
          holdId: "hld_order_reservation_rsv_1",
          releaseReason: "manual",
        },
        context,
      ),
    ).rejects.toThrow("Only manual inventory holds can be released by sellers.");
    await services.releaseHold(
      {
        accountId: "acc_seller",
        holdId: "hld_order_reservation_rsv_1",
        releaseReason: "order-cancelled",
      },
      withInventorySystemHoldReleaseAuthority(context),
    );

    const released = readAllEvents().find((event) => event.eventType === "inventory.hold.released");
    expect(released).toMatchObject({
      performedByUserId: "usr_test",
      forAccountId: "acc_seller",
      payload: expect.objectContaining({
        releaseReason: "order-cancelled",
      }),
    });
  });

  it("releases a hold the read model does not have yet, for its own account only", async () => {
    const { eventStore, readAllEvents } = createInMemoryEventStore();
    const services = createInventoryHoldRuntime({
      eventStore,
      checkpointStore: {} as never,
      db: createInventoryDb({ holdRows: [] }),
    });
    await eventStore.appendToStream({
      streamId: "inventory.hold-hld_unprojected",
      expectedVersion: "no_stream",
      events: [
        {
          eventType: "inventory.hold.placed",
          payload: {
            holdId: "hld_unprojected",
            accountId: "acc_seller",
            itemId: "inv_1",
            quantity: 1,
            reason: "Ordering commitment",
            notes: null,
            purpose: "order",
            sourceRef: { orderId: "ord_1", reservationRequestId: "rsv_1" },
            expiresAt: null,
          },
        },
      ],
      context,
    });
    const release = (holdId: string, accountId: string) =>
      services.releaseHold(
        { accountId, holdId, releaseReason: "order-cancelled" },
        withInventorySystemHoldReleaseAuthority(context),
      );

    expect(await services.getHoldState("hld_unprojected", "acc_other")).toBeNull();
    expect(await services.getHoldState("hld_missing", "acc_seller")).toBeNull();
    await expect(release("hld_unprojected", "acc_other")).rejects.toThrow("Inventory hold not found.");
    await expect(release("hld_missing", "acc_seller")).rejects.toThrow("Inventory hold not found.");
    await expect(
      services.releaseHold({ accountId: "acc_seller", holdId: "hld_unprojected", releaseReason: "manual" }, context),
    ).rejects.toThrow("Only manual inventory holds can be released by sellers.");
    expect(readAllEvents().some((event) => event.eventType === "inventory.hold.released")).toBe(false);

    await expect(release("hld_unprojected", "acc_seller")).resolves.toEqual({ holdId: "hld_unprojected", version: 2 });
    expect(await services.getHoldState("hld_unprojected", "acc_seller")).toMatchObject({ status: "released" });
  });

  describe("lapsed checkout holds", () => {
    const now = "2026-07-07T00:01:00.000Z";
    async function placeCheckoutHold(
      eventStore: EventStore,
      holdId: string,
      accountId = "acc_seller",
      placedIn: typeof context = context,
    ) {
      await eventStore.appendToStream({
        streamId: `inventory.hold-${holdId}`,
        expectedVersion: "no_stream",
        context: placedIn,
        events: [
          {
            eventType: "inventory.hold.placed",
            payload: {
              holdId,
              accountId,
              itemId: "inv_1",
              quantity: 1,
              reason: "Checkout reservation",
              notes: null,
              purpose: "checkout",
              sourceRef: { checkoutSessionId: "chk_1", lineKey: holdId },
              expiresAt: "2026-07-07T00:00:00.000Z",
            },
          },
        ],
      });
    }
    /** One hold that is really lapsed, after two the read model still lists although they are not. */
    async function setUp() {
      const { eventStore, readAllEvents } = createInMemoryEventStore();
      for (const holdId of ["hld_released", "hld_extended", "hld_lapsed"]) await placeCheckoutHold(eventStore, holdId);
      const listed = ["hld_released", "hld_extended", "hld_lapsed"].map((hold_id) => ({ hold_id, expires_at: now }));
      const db = createInventoryDb({ holdRows: listed });
      const services = createInventoryHoldRuntime({ eventStore, db, checkpointStore: {} as never });
      await services.commandHandler({
        streamId: "inventory.hold-hld_released",
        command: { type: "ReleaseInventoryHold", releasedAt: now, releaseReason: "checkout-cancelled" },
        context,
      });
      await services.commandHandler({
        streamId: "inventory.hold-hld_extended",
        command: {
          type: "ExtendInventoryHold",
          extendedAt: now,
          expiresAt: "2026-07-07T00:10:00.000Z",
          maxExtensionCount: 2,
        },
        context,
      });
      const expired = () => readAllEvents().filter((event) => event.eventType === "inventory.hold.expired");
      return { eventStore, db, services, listed, expired };
    }

    it("passes over a hold that has ended or was extended when a checkout asks its seller for stock", async () => {
      const { services, expired } = await setUp();
      await expect(services.expireDueCheckoutHolds({ now, accountId: "acc_seller" }, context)).resolves.toEqual([
        { holdId: "hld_lapsed", version: 2 },
      ]);
      expect(expired().map((event) => event.payload.holdId)).toEqual(["hld_lapsed"]);
    });

    it.each(["concurrency conflict", "refusal"])(
      "goes on when somebody else ends a hold between its check and its end (%s)",
      async (kind) => {
        const { eventStore, db, listed, expired } = await setUp();
        await placeCheckoutHold(eventStore, "hld_raced");
        listed.unshift({ hold_id: "hld_raced", expires_at: now });
        const streamId = "inventory.hold-hld_raced";
        const endElsewhere = () =>
          eventStore.appendToStream({
            streamId,
            expectedVersion: 1,
            context,
            events: [{ eventType: "inventory.hold.expired", payload: { holdId: "hld_raced", expiredAt: now } }],
          });
        let reads = 0;
        const racing = createInventoryHoldRuntime({
          eventStore: {
            ...eventStore,
            readStream: async (input) => {
              if (kind === "refusal" && input.streamId === streamId && ++reads === 2) await endElsewhere();
              return eventStore.readStream(input);
            },
            appendToStream: async (input) => {
              if (kind === "concurrency conflict" && input.streamId === streamId) await endElsewhere();
              return eventStore.appendToStream(input);
            },
          },
          db,
          checkpointStore: {} as never,
        });
        await expect(racing.expireDueCheckoutHolds({ now, accountId: "acc_seller" }, context)).resolves.toEqual([
          { holdId: "hld_lapsed", version: 2 },
        ]);
        expect(expired().map((event) => event.payload.holdId)).toEqual(["hld_raced", "hld_lapsed"]);
      },
    );

    it("ends every seller's lapsed holds under its own tenant and account and goes on past one it cannot end", async () => {
      const { eventStore, db, listed, expired } = await setUp();
      await placeCheckoutHold(eventStore, "hld_other_seller", "acc_other", {
        ...context,
        tenantId: "tnt_other" as TenantId,
      });
      await placeCheckoutHold(eventStore, "hld_busy");
      await placeCheckoutHold(eventStore, "hld_broken");
      listed.unshift({ hold_id: "hld_broken", expires_at: now }, { hold_id: "hld_busy", expires_at: now });
      listed.push({ hold_id: "hld_other_seller", expires_at: now });
      const refusals = new Map<string, Error>([
        ["inventory.hold-hld_busy", Object.assign(new Error("moved"), { code: "concurrency_conflict" })],
        ["inventory.hold-hld_broken", new TypeError("a detail that stays out of the log")],
      ]);
      const services = createInventoryHoldRuntime({
        eventStore: {
          ...eventStore,
          appendToStream: async (input) => {
            const refusal = refusals.get(input.streamId);
            if (refusal) throw refusal;
            return eventStore.appendToStream(input);
          },
        },
        db,
        checkpointStore: {} as never,
      });
      const system = {
        tenantId: "tnt_system" as TenantId,
        audit: { performedByUserId: "usr_system" as UserId, forAccountId: "acc_system" as AccountId },
      };

      await expect(services.sweepDueCheckoutHolds({ now }, system)).resolves.toEqual({
        checked: 6,
        expired: 2,
        skipped: 2,
        problems: [
          { holdId: "hld_broken", detail: "TypeError" },
          { holdId: "hld_busy", detail: "Error" },
        ],
      });
      expect(expired()).toEqual([
        expect.objectContaining({
          tenantId: "tnt_test",
          performedByUserId: "usr_system",
          forAccountId: "acc_seller",
          payload: { holdId: "hld_lapsed", expiredAt: now },
        }),
        expect.objectContaining({
          tenantId: "tnt_other",
          performedByUserId: "usr_system",
          forAccountId: "acc_other",
          payload: { holdId: "hld_other_seller", expiredAt: now },
        }),
      ]);
      expect(db.query).toHaveBeenLastCalledWith(expect.stringContaining("FROM inventory_holds"), [
        now,
        500,
        null,
        null,
        null,
      ]);
    });
  });
});
