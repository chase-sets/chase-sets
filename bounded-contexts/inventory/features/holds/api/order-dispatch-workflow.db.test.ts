import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  createSubscriptionRunner,
  drainContextRuntime,
  resolveModuleSubscriptions,
} from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  initializeConfigurationConsumer,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import { module as inventoryModule } from "../../..";
import { withInventoryMutationAttempt } from "../../../support/runtime-support/mutation-attempt";
import { createInventoryServices } from "../../../support/runtime-support/services";
import { getInventoryHoldableItem } from "../../inventory-items/read-model/queries";
import { orderReservationHoldId } from "../../reservations/api/order-reservation-workflow";
import type { InventoryHoldServices } from "./runtime";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for the order dispatch proof.");
const describeDb = databaseUrl ? describe : describe.skip;
const accountId = "acc_seller";
const seller: EventStoreContext = {
  tenantId: "tnt_shared",
  audit: { performedByUserId: "usr_seller", forAccountId: accountId },
};
/** The order and its shipment are recorded by whoever caused them, not always by the seller. */
const buyer: EventStoreContext = {
  tenantId: "tnt_shared",
  audit: { performedByUserId: "usr_buyer", forAccountId: "acc_buyer" },
};
const dispatchedAt = "2026-12-20T12:00:00.000Z";
type Line = Readonly<{ itemId: string; quantity: number; holdId?: string }>;

describeDb("Inventory order dispatch workflow", () => {
  let snapshots: MultiContextTestSnapshots<"inventory" | "marketplace" | "ordering" | "fulfillment"> | undefined;
  let pools: Readonly<Record<"inventory" | "marketplace" | "ordering" | "fulfillment", PgTransactionalPool>>;
  let services: ReturnType<typeof createInventoryServices>;

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(databaseUrl!, "inventory_order_dispatch", {
      inventory: (database) => bootstrapContextDatabase(inventoryModule, database),
      marketplace: (database) => database.query(eventCorePostgresSchemaSql),
      ordering: (database) => database.query(eventCorePostgresSchemaSql),
      fulfillment: (database) => database.query(eventCorePostgresSchemaSql),
    });
  });
  beforeEach(async () => {
    pools = await snapshots!.restore();
    await initializeConfigurationConsumer(pools.inventory, { storeId: "inventory", incarnation: "test-inventory" });
    await initializeConfigurationConsumer(pools.marketplace, { storeId: "test-consumer", incarnation: "test" });
    services = createInventoryServices(createProjectionAwarePool(pools.inventory), {
      stockReservationConsumerPool: pools.marketplace,
    });
    await services.storageLocations.commandHandler({
      streamId: "inventory.storage-location-loc_shelf",
      context: seller,
      command: {
        type: "CreateStorageLocation",
        storageLocationId: "loc_shelf",
        accountId,
        name: "Shelf",
        shipFromCode: "60601",
        shipFromAddress: {
          name: "Seller",
          line1: "1 Main St",
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
        },
      },
    });
  });
  afterAll(async () => snapshots?.close());

  async function projectInventory() {
    await drainContextRuntime(
      {
        subscriptionRunners: resolveModuleSubscriptions([
          {
            contextName: "inventory",
            module: { ...inventoryModule, buildSubscriptions: () => [], eventSubscriptions: [], eventReactions: [] },
            services,
            pool: pools.inventory,
            projectionHandlerSets: inventoryModule.projectionHandlerSets?.(services) ?? [],
          },
        ]),
      },
      { settleIdleCheckpoints: true },
    );
  }

  async function createItem(itemId: string, totalQuantity: number) {
    await services.items.commandHandler({
      streamId: `inventory.item-${itemId}`,
      command: {
        type: "CreateInventoryItem",
        itemId: itemId as never,
        accountId,
        catalogItemId: "cat_card",
        productId: "cat_card::" as never,
        selectedOptions: [],
        storageLocationId: "loc_shelf",
        totalQuantity,
        acquisitionOccurrence: { kind: "unknown" },
        commandOccurredAt: "2026-12-14T12:00:00.000Z",
      },
      context: seller,
    });
    await projectInventory();
  }

  function runner(name: "order-reservation-workflow" | "order-dispatch-workflow", using = services) {
    const subscription = (inventoryModule.buildSubscriptions?.(using) ?? []).find(
      (candidate) => candidate.subscriptionName === `inventory.${name}`,
    );
    const source = name === "order-dispatch-workflow" ? pools.fulfillment : pools.ordering;
    return createSubscriptionRunner("inventory", pools.inventory, source, subscription!);
  }

  const requests = (orderId: string, lines: readonly Line[]) =>
    lines.map((line, index) => ({
      reservationRequestId: `rsv_${orderId}_${index}`,
      inventoryItemId: line.itemId,
      sellerAccountId: accountId,
      quantity: line.quantity,
      ...(line.holdId ? { holdId: line.holdId } : {}),
    }));
  const holdStatus = async (orderId: string, index = 0) =>
    (await services.holds.getHoldState(orderReservationHoldId(`rsv_${orderId}_${index}`), accountId))?.status ?? null;

  async function placeOrder(orderId: string, lines: readonly Line[]) {
    await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
      streamId: `ordering.order-${orderId}`,
      expectedVersion: "no_stream",
      events: [
        { eventType: "ordering.order.created", payload: { orderId, reservationRequests: requests(orderId, lines) } },
      ],
      context: buyer,
    });
    await drainContextRuntime({ subscriptionRunners: [runner("order-reservation-workflow")] });
  }

  /** What a buyer's checkout reserves before there is an order. */
  async function holdForCheckout(holdId: string, itemId: string, quantity: number) {
    await services.holds.createHold(
      {
        holdId: holdId as never,
        accountId,
        itemId,
        quantity,
        reason: "Checkout",
        purpose: "checkout",
        sourceRef: { checkoutSessionId: "chk_1" as never, lineKey: "line_1" },
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
      withInventoryMutationAttempt(seller, randomUUID()),
    );
  }

  const shipmentRouting = (orderId: string) => ({
    shipmentId: `shp_${orderId}`,
    orderId,
    buyerAccountId: "acc_buyer",
    sellerAccountId: accountId,
  });
  type ShipmentFact = Readonly<{ eventType: string; payload: JsonObject }>;
  const dispatchOf = (orderId: string): ShipmentFact => ({
    eventType: "fulfillment.shipment.dispatched",
    payload: { ...shipmentRouting(orderId), trackingIdentifier: null, dispatchedAt },
  });
  /** Records a shipment and how it left. */
  async function recordShipment(orderId: string, left = [dispatchOf(orderId)]) {
    await createPostgresEventStore({ pool: pools.fulfillment }).appendToStream({
      streamId: `fulfillment.shipment-shp_${orderId}`,
      expectedVersion: "no_stream",
      events: [
        { eventType: "fulfillment.shipment.created", payload: shipmentRouting(orderId) },
        { eventType: "fulfillment.shipment.packing-started", payload: { shipmentId: `shp_${orderId}` } },
        ...left,
      ],
      context: buyer,
    });
  }
  async function ship(orderId: string, left = [dispatchOf(orderId)]) {
    await recordShipment(orderId, left);
    await drainContextRuntime({ subscriptionRunners: [runner("order-dispatch-workflow")] });
  }

  async function stock(itemId: string) {
    await projectInventory();
    const item = await getInventoryHoldableItem(pools.inventory, { itemId, accountId });
    return item && { total: item.total_quantity, held: item.held_quantity, available: item.available_quantity };
  }
  async function soldEntries(itemId: string) {
    return (
      await pools.inventory.query<{ quantity_delta: number; order_id: string }>(
        `SELECT quantity_delta, source_ref ->> 'orderId' AS order_id FROM inventory_item_ledger
         WHERE item_id = $1 AND reason_code = 'sale-consumed' ORDER BY occurred_at, ledger_entry_id`,
        [itemId],
      )
    ).rows;
  }
  async function applications() {
    return (
      await pools.inventory.query<{ status: string }>(
        "SELECT status FROM event_subscription_applications WHERE event_type = 'fulfillment.shipment.dispatched'",
      )
    ).rows.map((row) => row.status);
  }

  it("lowers the total by what shipped and leaves what is for sale unchanged", async () => {
    await createItem("inv_card", 5);
    await createItem("inv_other", 3);
    await placeOrder("ord_1", [
      { itemId: "inv_card", quantity: 1 },
      { itemId: "inv_other", quantity: 2 },
    ]);
    await placeOrder("ord_waiting", [{ itemId: "inv_card", quantity: 1 }]);
    expect(await stock("inv_card")).toEqual({ total: 5, held: 2, available: 3 });

    await ship("ord_1");

    expect(await stock("inv_card")).toEqual({ total: 4, held: 1, available: 3 });
    expect(await stock("inv_other")).toEqual({ total: 1, held: 0, available: 1 });
    expect(await soldEntries("inv_card")).toEqual([{ quantity_delta: -1, order_id: "ord_1" }]);
    expect(await soldEntries("inv_other")).toEqual([{ quantity_delta: -2, order_id: "ord_1" }]);
    expect(await holdStatus("ord_waiting")).toBe("active");
    expect(await applications()).toEqual(["applied"]);
  });

  it("waits for the seller with the units of a packed order that was lost in a dispute", async () => {
    await createItem("inv_card", 5);
    await placeOrder("ord_packed", [{ itemId: "inv_card", quantity: 2 }]);
    await placeOrder("ord_waiting", [{ itemId: "inv_card", quantity: 1 }]);
    const cancel = async (orderId: string, packing: JsonObject) => {
      await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
        streamId: `ordering.order-${orderId}`,
        expectedVersion: 1,
        events: [
          {
            eventType: "ordering.order.cancelled",
            payload: {
              orderId,
              cancelledAt: dispatchedAt,
              reason: "payment-dispute-lost",
              ...packing,
              reservationRequests: requests(orderId, [{ itemId: "inv_card", quantity: 1 }]),
            },
          },
        ],
        context: buyer,
      });
      await drainContextRuntime({ subscriptionRunners: [runner("order-reservation-workflow")] });
    };

    await cancel("ord_packed", { packingStartedAt: "2026-12-19T12:00:00.000Z" });
    await cancel("ord_waiting", {});

    // The packed units left the stock, so nobody can buy them; the order nobody had packed is for sale again.
    expect(await stock("inv_card")).toEqual({ total: 3, held: 0, available: 3 });
    const pending = await services.restockDecisions.listPending({ accountId } as never);
    expect(pending.items).toEqual([
      expect.objectContaining({ order_id: "ord_packed", quantity: 2, status: "pending" }),
    ]);

    await services.restockDecisions.recordDecision(
      { accountId, decisionId: pending.items[0]!.decision_id, expectedVersion: 1, outcome: "restocked" },
      withInventoryMutationAttempt(seller, randomUUID()),
    );
    expect(await stock("inv_card")).toEqual({ total: 5, held: 0, available: 5 });

    // A parcel that was sent after all takes nothing out a second time.
    await ship("ord_packed");
    expect(await stock("inv_card")).toEqual({ total: 5, held: 0, available: 5 });
  });

  it("takes nothing out twice when the same dispatch is replayed", async () => {
    await createItem("inv_card", 5);
    await placeOrder("ord_1", [{ itemId: "inv_card", quantity: 2 }]);
    await ship("ord_1");
    await pools.inventory.query("TRUNCATE event_subscription_applications, event_subscription_checkpoints CASCADE");

    await drainContextRuntime({ subscriptionRunners: [runner("order-dispatch-workflow")] });

    expect(await stock("inv_card")).toEqual({ total: 3, held: 0, available: 3 });
    expect(await soldEntries("inv_card")).toHaveLength(1);
    expect(await applications()).toEqual(["applied"]);
  });

  it("consumes the hold an order took over from its checkout, and the one it placed when that had ended", async () => {
    await createItem("inv_card", 5);
    await holdForCheckout("hld_kept", "inv_card", 1);
    await holdForCheckout("hld_ended", "inv_card", 2);
    await services.holds.commandHandler({
      streamId: "inventory.hold-hld_ended",
      command: { type: "ExpireInventoryHold", expiredAt: "2099-01-01T00:00:00.000Z" },
      context: seller,
    });
    await placeOrder("ord_kept", [{ itemId: "inv_card", quantity: 1, holdId: "hld_kept" }]);
    await placeOrder("ord_ended", [{ itemId: "inv_card", quantity: 2, holdId: "hld_ended" }]);
    expect((await services.holds.getHoldState("hld_kept", accountId))?.purpose).toBe("order");
    expect(await holdStatus("ord_ended")).toBe("active");
    expect(await stock("inv_card")).toEqual({ total: 5, held: 3, available: 2 });

    await ship("ord_kept");
    await ship("ord_ended");

    expect(await stock("inv_card")).toEqual({ total: 2, held: 0, available: 2 });
    expect((await services.holds.getHoldState("hld_kept", accountId))?.status).toBe("consumed");
    expect((await services.holds.getHoldState("hld_ended", accountId))?.status).toBe("expired");
    expect(await soldEntries("inv_card")).toEqual(
      expect.arrayContaining([
        { quantity_delta: -1, order_id: "ord_kept" },
        { quantity_delta: -2, order_id: "ord_ended" },
      ]),
    );
  });

  it("finds the order of an older dispatch that names only its shipment", async () => {
    await createItem("inv_card", 5);
    await placeOrder("ord_old", [{ itemId: "inv_card", quantity: 1 }]);

    await ship("ord_old", [
      { eventType: "fulfillment.shipment.dispatched", payload: { shipmentId: "shp_ord_old", dispatchedAt } },
    ]);

    expect(await stock("inv_card")).toEqual({ total: 4, held: 0, available: 4 });
  });

  it("takes units out once, also when nobody recorded the dispatch", async () => {
    await createItem("inv_card", 5);
    for (const orderId of ["ord_1", "ord_2", "ord_3"]) {
      await placeOrder(orderId, [{ itemId: "inv_card", quantity: 1 }]);
    }
    const delivered = (orderId: string): ShipmentFact => ({
      eventType: "fulfillment.shipment.delivered",
      payload: { shipmentId: `shp_${orderId}`, orderId, buyerAccountId: "acc_buyer", deliveredAt: dispatchedAt },
    });

    await ship("ord_1", [dispatchOf("ord_1"), delivered("ord_1")]);
    await ship("ord_2", [delivered("ord_2")]);
    await ship("ord_3", [
      {
        eventType: "fulfillment.shipment.returned",
        payload: { shipmentId: "shp_ord_3", reason: null, returnedAt: dispatchedAt },
      },
    ]);

    expect(await stock("inv_card")).toEqual({ total: 2, held: 0, available: 2 });
    expect(await soldEntries("inv_card")).toHaveLength(3);
  });

  it("consumes every line of an order with more than 64 of them", async () => {
    await createItem("inv_card", 80);
    await placeOrder(
      "ord_large",
      Array.from({ length: 70 }, () => ({ itemId: "inv_card", quantity: 1 })),
    );

    await ship("ord_large");

    expect(await stock("inv_card")).toEqual({ total: 10, held: 0, available: 10 });
  }, 120_000);

  it("leaves a released hold and an order without holds alone", async () => {
    await createItem("inv_card", 5);
    await placeOrder("ord_cancelled", [{ itemId: "inv_card", quantity: 1 }]);
    await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
      streamId: "ordering.order-ord_cancelled",
      expectedVersion: 1,
      events: [
        {
          eventType: "ordering.order.cancelled",
          payload: {
            orderId: "ord_cancelled",
            cancelledAt: "2026-12-19T12:00:00.000Z",
            reason: "buyer-cancelled",
            reservationRequests: requests("ord_cancelled", [{ itemId: "inv_card", quantity: 1 }]),
          },
        },
      ],
      context: buyer,
    });
    await drainContextRuntime({ subscriptionRunners: [runner("order-reservation-workflow")] });

    await ship("ord_cancelled");
    await ship("ord_without_holds");

    expect(await holdStatus("ord_cancelled")).toBe("released");
    expect(await stock("inv_card")).toEqual({ total: 5, held: 0, available: 5 });
    expect(await applications()).toEqual(["applied", "applied"]);
  });

  it("takes out all of a shipment or none of it, and finishes on a later pass", async () => {
    await createItem("inv_card", 5);
    await createItem("inv_other", 3);
    await placeOrder("ord_1", [
      { itemId: "inv_card", quantity: 1 },
      { itemId: "inv_other", quantity: 1 },
    ]);
    await recordShipment("ord_1");
    const consumed = new Set<string>();
    const commandHandler: InventoryHoldServices["commandHandler"] = async (input) => {
      if (consumed.size === 1 && !consumed.has(input.streamId)) {
        throw Object.assign(new Error("Another writer was first."), { code: "concurrency_conflict" });
      }
      const result = await services.holds.commandHandler(input);
      consumed.add(input.streamId);
      return result;
    };
    const interrupted = { ...services, holds: { ...services.holds, commandHandler } };

    await runner("order-dispatch-workflow", interrupted)
      .runOnce()
      .catch(() => undefined);

    expect(consumed.size).toBe(1);
    expect([await holdStatus("ord_1", 0), await holdStatus("ord_1", 1)]).toEqual(["active", "active"]);
    expect(await stock("inv_card")).toEqual({ total: 5, held: 1, available: 4 });
    expect(await applications()).not.toContain("poison");

    await drainContextRuntime({ subscriptionRunners: [runner("order-dispatch-workflow")] });

    expect(await stock("inv_card")).toEqual({ total: 4, held: 0, available: 4 });
    expect(await stock("inv_other")).toEqual({ total: 2, held: 0, available: 2 });
    expect(await applications()).toEqual(["applied"]);
  });

  it("restores the total when a returned order is put back in stock", async () => {
    await createItem("inv_card", 5);
    await placeOrder("ord_1", [{ itemId: "inv_card", quantity: 1 }]);
    await ship("ord_1");

    const { decisionId, version } = await services.restockDecisions.markPending(
      {
        accountId,
        orderId: "ord_1",
        itemId: "inv_card",
        quantity: 1,
        reservationRequestId: "rsv_ord_1_0",
        source: "shipment-returned",
        shipmentId: "shp_ord_1",
        returnReason: null,
        pendingAt: "2026-12-22T12:00:00.000Z",
      },
      seller,
    );
    await services.restockDecisions.recordDecision(
      { decisionId, accountId, outcome: "restocked", damageNote: null, expectedVersion: version },
      withInventoryMutationAttempt(seller, randomUUID()),
    );

    expect(await stock("inv_card")).toEqual({ total: 5, held: 0, available: 5 });
  });
});
