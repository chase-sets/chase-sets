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
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { reservationInput, type RequestTerminalBinding } from "@chase-sets/event-core/owner-stream-reservation";
import type { OrderingOrderCreatedPayload } from "@chase-sets/event-core/public-event-payloads";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { JsonObject } from "@chase-sets/primitives/json";
import {
  createPgPool,
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  initializeConfigurationConsumer,
  openRequestTerminalInTransaction,
  ownerPredicateKey,
  readOwnerPredicateSealInTransaction,
  reserveOwnerPredicateInTransaction,
  withPgTransaction,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "..";
import { orderReservationHoldId } from "../features/reservations/api/order-reservation-workflow";
import { createInventoryServices } from "../support/runtime-support/services";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for the single-connection order reservation proof.");
const describeDb = databaseUrl ? describe : describe.skip;
const names = ["inventory", "marketplace", "ordering"] as const;
const consumer = { storeId: "synthetic-pricing-consumer", incarnation: "synthetic-order-reservation" };
const accountId = "acc_synthetic_seller";
const itemId = "inv_synthetic_order";
const secondItemId = "inv_synthetic_order_second";
const context: EventStoreContext = {
  tenantId: "tnt_synthetic",
  audit: { performedByUserId: "usr_synthetic", forAccountId: accountId },
};
const closePool = async (pool: PgTransactionalPool | undefined) =>
  (pool as unknown as { end(): Promise<void> } | undefined)?.end();

// A one-connection client pool stands in for Inventory's size-1 PgBouncer transaction pool in the worker. The
// order reservation runs inside the subscription's projection transaction, which holds that only connection.
describeDb("Inventory order reservation on a single-connection pool", () => {
  let pools: Readonly<Record<(typeof names)[number], PgTransactionalPool>>;
  let inventoryUrl: string;
  let single: PgTransactionalPool | undefined;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, names, "inventory_order_single_connection");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    inventoryUrl = urls.inventory;
  });
  beforeEach(async () => {
    await closePool(single);
    single = undefined;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await initializeConfigurationConsumer(pools.inventory, {
      storeId: "inventory",
      incarnation: "synthetic-inventory",
    });
    await pools.marketplace.query(eventCorePostgresSchemaSql);
    await initializeConfigurationConsumer(pools.marketplace, consumer);
    await pools.ordering.query(eventCorePostgresSchemaSql);
  });
  afterAll(async () => {
    await closePool(single);
    if (pools) await closeMultiContextTestPools(pools);
  });

  async function createProjectedItems(itemIds: readonly string[]) {
    const services = createInventoryServices(pools.inventory, { stockReservationConsumerPool: pools.marketplace });
    await services.storageLocations.commandHandler({
      streamId: "inventory.storage-location-loc_synthetic_order",
      context,
      command: {
        type: "CreateStorageLocation",
        storageLocationId: "loc_synthetic_order",
        accountId,
        name: "Synthetic",
        shipFromCode: "60601",
        shipFromAddress: {
          name: "Synthetic",
          line1: "1 Main St",
          city: "Chicago",
          state: "IL",
          postalCode: "60601",
          country: "US",
        },
      },
    });
    for (const itemId of itemIds)
      await services.items.commandHandler({
        streamId: `inventory.item-${itemId}`,
        command: {
          type: "CreateInventoryItem",
          itemId: itemId as never,
          accountId,
          catalogItemId: "cat_synthetic_order",
          productId: "cat_synthetic_order::" as never,
          selectedOptions: [],
          storageLocationId: "loc_synthetic_order",
          totalQuantity: 5,
          acquisitionOccurrence: { kind: "unknown" },
          commandOccurredAt: "2026-12-14T12:00:00.000Z",
        },
        context,
      });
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

  /** An open Pricing decision on this seller's stock predicate, as a repricing evaluation leaves it. */
  async function openStockPredicateDecision(itemId: string) {
    const key = ownerPredicateKey("repricing-stock", accountId, itemId);
    const requestId = `synthetic-${randomUUID()}`;
    const target = { sellerAccountId: accountId, fixture: "synthetic-stock-decision" };
    const reservation = await withPgTransaction(pools.inventory, async (db) => {
      const seal = await readOwnerPredicateSealInTransaction(db, key);
      expect(seal).toBeDefined();
      return reserveOwnerPredicateInTransaction(db, {
        reservationId: requestId,
        operationId: requestId,
        ownerStreamId: key,
        resourceKey: key,
        purpose: "synthetic-pricing-predicate",
        consumer: { ...consumer, requestId },
        seal: seal!,
        target,
        commandFingerprint: requestId,
      });
    });
    const binding: RequestTerminalBinding = {
      consumerStoreId: consumer.storeId,
      consumerIncarnation: consumer.incarnation,
      requestId,
      commandFingerprint: requestId,
      target,
      reservations: [reservationInput(reservation)],
      preparationDeadline: "2099-01-01T00:00:00.000Z",
    };
    await withPgTransaction(pools.marketplace, (db) => openRequestTerminalInTransaction(db, binding));
    return {
      key,
      status: async () =>
        (
          await pools.marketplace.query<{ status: string }>(
            "SELECT status FROM event_request_terminals WHERE consumer_store_id = $1 AND request_id = $2",
            [consumer.storeId, requestId],
          )
        ).rows[0]?.status,
    };
  }

  async function reserveThroughSingleConnectionWorker(itemIds: readonly string[]) {
    await createProjectedItems(itemIds);
    const decisions = [];
    for (const itemId of itemIds) decisions.push(await openStockPredicateDecision(itemId));
    single = createPgPool(inventoryUrl, { max: 1, connectionTimeoutMillis: 3_000 });
    // The worker host wraps each context pool this way before building its services.
    const services = createInventoryServices(createProjectionAwarePool(single), {
      stockReservationConsumerPool: pools.marketplace,
    });
    const subscription = (inventoryModule.buildSubscriptions?.(services) ?? []).find(
      (candidate) => candidate.subscriptionName === "inventory.order-reservation-workflow",
    );
    expect(subscription).toBeDefined();
    const reservationRequestIds = itemIds.map((_, index) => `rsv_synthetic_single_${index}`);
    const order: OrderingOrderCreatedPayload = {
      orderId: "ord_synthetic_single",
      reservationRequests: itemIds.map((inventoryItemId, index) => ({
        reservationRequestId: reservationRequestIds[index]!,
        inventoryItemId,
        sellerAccountId: accountId,
        quantity: 1,
      })),
    };
    await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
      streamId: "ordering.order-ord_synthetic_single",
      expectedVersion: "no_stream",
      events: [{ eventType: "ordering.order.created", payload: order }],
      context,
    });

    await drainContextRuntime({
      subscriptionRunners: [createSubscriptionRunner("inventory", single, pools.ordering, subscription!)],
    });

    const applications = await pools.inventory.query<{ status: string; error_message: string | null }>(
      "SELECT status, error_message FROM event_subscription_applications WHERE event_type = 'ordering.order.created'",
    );
    expect(applications.rows).toEqual([{ status: "applied", error_message: null }]);
    for (const decision of decisions) expect(await decision.status()).toBe("ABORTED");
    for (const reservationRequestId of reservationRequestIds)
      expect((await services.reservations.getReservationState(reservationRequestId)).status).toBe("confirmed");
    const invalidations = await pools.inventory.query<{ status: string }>(
      "SELECT status FROM event_owner_stream_invalidations WHERE owner_stream_id = ANY($1::text[])",
      [decisions.map((decision) => decision.key)],
    );
    expect(invalidations.rows).toEqual(decisions.map(() => ({ status: "APPLIED" })));
  }

  /** Delivers one Ordering event through the worker's order subscription; no hold is ever projected. */
  async function deliverOrderEvent(
    services: ReturnType<typeof createInventoryServices>,
    orderId: string,
    eventType: string,
    payload: JsonObject,
    expectedVersion: "no_stream" | number,
  ) {
    await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
      streamId: `ordering.order-${orderId}`,
      expectedVersion,
      events: [{ eventType, payload }],
      context,
    });
    const subscription = (inventoryModule.buildSubscriptions?.(services) ?? []).find(
      (candidate) => candidate.subscriptionName === "inventory.order-reservation-workflow",
    );
    await drainContextRuntime({
      subscriptionRunners: [createSubscriptionRunner("inventory", single!, pools.ordering, subscription!)],
    });
  }

  it("gives a cancelled order's stock back while the hold read model has none of its holds", async () => {
    await createProjectedItems([itemId]);
    single = createPgPool(inventoryUrl, { max: 1, connectionTimeoutMillis: 3_000 });
    const services = createInventoryServices(createProjectionAwarePool(single), {
      stockReservationConsumerPool: pools.marketplace,
    });
    const request = (orderId: string) => ({
      reservationRequestId: `rsv_${orderId}`,
      inventoryItemId: itemId,
      sellerAccountId: accountId,
      quantity: 5,
    });
    const order = (orderId: string, checkoutHoldId?: string) =>
      deliverOrderEvent(
        services,
        orderId,
        "ordering.order.created",
        { orderId, reservationRequests: [{ ...request(orderId), holdId: checkoutHoldId ?? null }] },
        "no_stream",
      );
    const reservationStatus = async (orderId: string) =>
      (await services.reservations.getReservationState(`rsv_${orderId}`)).status;
    const holdId = orderReservationHoldId("rsv_ord_first");

    await order("ord_first");
    expect(await reservationStatus("ord_first")).toBe("confirmed");
    await deliverOrderEvent(
      services,
      "ord_first",
      "ordering.order.cancelled",
      {
        orderId: "ord_first",
        cancelledAt: "2026-12-14T13:00:00.000Z",
        reason: "support-cancel-order",
        reservationRequests: [{ ...request("ord_first"), holdId, status: "confirmed" }],
      },
      1,
    );

    expect((await pools.inventory.query("SELECT hold_id FROM inventory_holds")).rows).toEqual([]);
    expect(await reservationStatus("ord_first")).toBe("released");
    expect((await services.holds.getHoldState(holdId, accountId))?.status).toBe("released");
    // Every unit is for sale again, also to an order whose checkout hold is gone.
    await order("ord_second", "hld_checkout_gone");
    expect(await services.reservations.getReservationState("rsv_ord_second")).toMatchObject({
      status: "confirmed",
      holdId: orderReservationHoldId("rsv_ord_second"),
    });
    // The same cancellation told again gives nothing back a second time.
    await deliverOrderEvent(
      services,
      "ord_first",
      "ordering.order.cancelled",
      {
        orderId: "ord_first",
        cancelledAt: "2026-12-14T13:00:00.000Z",
        reason: "support-cancel-order",
        reservationRequests: [{ ...request("ord_first"), holdId, status: "confirmed" }],
      },
      2,
    );
    await order("ord_too_many");
    expect(await reservationStatus("ord_too_many")).not.toBe("confirmed");

    // Another line's rejection can cancel an order before it records this confirmation. It still names the hold
    // it asked for.
    await deliverOrderEvent(
      services,
      "ord_second",
      "ordering.order.cancelled",
      {
        orderId: "ord_second",
        cancelledAt: "2026-12-14T13:05:00.000Z",
        reason: "inventory-unavailable",
        reservationRequests: [{ ...request("ord_second"), holdId: "hld_checkout_gone", status: "pending" }],
      },
      1,
    );
    expect(await reservationStatus("ord_second")).toBe("released");
    await order("ord_third");
    expect(await reservationStatus("ord_third")).toBe("confirmed");
  });

  it("aborts an open stock predicate decision and confirms the reservation without a second connection", async () => {
    await reserveThroughSingleConnectionWorker([itemId]);
  });

  it("settles each item's open stock predicate decision in a multi-item order", async () => {
    await reserveThroughSingleConnectionWorker([itemId, secondItemId]);
  });
});
