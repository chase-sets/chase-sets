import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  createSubscriptionRunner,
  resolveModuleProjectionGroups,
  syncProjectionGroup,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  eventCorePostgresSchemaSql,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { EventRecordToStore } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { createId } from "@chase-sets/primitives/typed-ids";
import { module as fulfillmentModule } from "../../../index";
import { buildFulfillmentShipmentProjectionHandlers } from "../read-model/projection";

const now = "2026-10-04T00:00:00.000Z";
const context = {
  tenantId: "tnt_one_shipment" as never,
  audit: { performedByUserId: "usr_buyer" as never, forAccountId: "acc_buyer" as never },
};
const address = { name: "A", line1: "1 Main", city: "Austin", state: "TX", postalCode: "78701", country: "US" };
const projectionName = "fulfillment-order-source-projection";

describe("An order has one shipment", () => {
  let pools: Record<"ordering" | "fulfillment", PgTransactionalPool>;
  let services: ReturnType<typeof fulfillmentModule.createServices>;

  beforeAll(async () => {
    const adminUrl = process.env.TEST_DATABASE_URL;
    if (!adminUrl) throw new Error("TEST_DATABASE_URL is required to prove one shipment per order.");
    const urls = createMultiContextTestDatabaseUrls(adminUrl, ["ordering", "fulfillment"], "one_shipment");
    await ensureMultiContextTestDatabases(adminUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.ordering.query(eventCorePostgresSchemaSql);
    await bootstrapContextDatabase(fulfillmentModule, pools.fulfillment);
    services = fulfillmentModule.createServices(createProjectionAwarePool(pools.fulfillment), {});
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  /** One worker's pass over the projection: it recovers after a crash, then applies what Ordering holds. */
  async function project() {
    const subscription = fulfillmentModule.buildSubscriptions!(services).find(
      (entry) => entry.projectionName === projectionName,
    )!;
    const [group] = resolveModuleProjectionGroups(
      [
        {
          contextName: "fulfillment",
          pool: pools.fulfillment,
          services,
          projectionHandlerSets: [],
          module: {
            ...fulfillmentModule,
            eventSubscriptions: fulfillmentModule.eventSubscriptions?.filter(
              (entry) => entry.projectionName === projectionName,
            ),
            buildProjectionGroups: () =>
              (fulfillmentModule.projectionGroups ?? []).filter((entry) => entry.projectionName === projectionName),
          },
        },
      ],
      [createSubscriptionRunner("fulfillment", pools.fulfillment, pools.ordering, subscription)],
    );
    await syncProjectionGroup(group!);
  }
  /** An order in Ordering's store: `ready()` records that it may ship, `append()` anything else. */
  async function order() {
    const orderId = createId("ord");
    const source = createPostgresEventStore({ pool: pools.ordering });
    let version = 0;
    const append = async (eventType: string, payload: EventRecordToStore["payload"]) => {
      await source.appendToStream({
        streamId: `ordering.order-${orderId}`,
        expectedVersion: version,
        context,
        events: [{ eventType, payload }],
      });
      version += 1;
    };
    await append("ordering.order.created", {
      orderId,
      buyerAccountId: "acc_buyer",
      sellerAccountId: "acc_seller",
      shippingOption: "standard",
      shippingDestinationSnapshot: address,
      shippingOriginSnapshot: address,
      lines: [
        {
          lineId: "line",
          catalogItemId: createId("cat"),
          productId: "cat_test::",
          itemTitle: "Card",
          itemSubtitle: null,
          productSummary: null,
          quantity: 1,
        },
      ],
    });
    const ready = () =>
      append("ordering.order.ready-for-fulfillment-recorded", { orderId, readyForFulfillmentAt: now });
    return { orderId, append, ready };
  }

  async function shipments(orderId: string) {
    const { rows } = await pools.fulfillment.query<{ stream_id: string }>(
      `SELECT stream_id FROM event_store_events
       WHERE event_type = 'fulfillment.shipment.created' AND payload->>'orderId' = $1 ORDER BY global_position`,
      [orderId],
    );
    return rows.map((row) => row.stream_id.replace("fulfillment.shipment-", ""));
  }

  /** A shipment of the order whose id does not come from the ready fact, as shipments of older releases have. */
  async function olderShipment(orderId: string) {
    const shipmentId = createId("shp");
    await services.shipments.commandHandler({
      streamId: `fulfillment.shipment-${shipmentId}`,
      context,
      command: {
        type: "CreateShipment",
        shipmentId,
        orderId: orderId as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        createdAt: now,
        shippingDestinationSnapshot: address,
        shippingOriginSnapshot: address,
        lines: [
          {
            lineId: createId("spl"),
            orderLineId: "line",
            catalogItemId: createId("cat"),
            productId: "cat_test::",
            itemTitle: "Card",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
      },
    });
    return shipmentId as string;
  }

  /** Writes the shipment pages the shipment projection would have written by now. */
  async function writePages() {
    const handlers = buildFulfillmentShipmentProjectionHandlers(pools.fulfillment);
    const store = createPostgresEventStore({ pool: pools.fulfillment });
    const { rows } = await pools.fulfillment.query<{ stream_id: string }>(
      "SELECT stream_id FROM event_store_streams WHERE stream_id LIKE 'fulfillment.shipment-%'",
    );
    for (const { stream_id: streamId } of rows) {
      for (const event of await store.readStream({ streamId })) {
        await handlers[event.eventType]?.(toTransportEvent(event));
      }
    }
    expect((await pages()).length).toBe(rows.length);
  }
  const pages = async () =>
    (await pools.fulfillment.query("SELECT shipment_id, status FROM fulfillment_shipment_pages")).rows;

  /** What PostgreSQL does to a database it recovers after a crash. */
  async function crash() {
    const { rows } = await pools.fulfillment.query<{ name: string }>(
      "SELECT oid::regclass::text AS name FROM pg_class WHERE relkind = 'r' AND relpersistence = 'u'",
    );
    const names = rows.map((row) => row.name);
    expect(names).toEqual(expect.arrayContaining(["fulfillment_shipment_pages", "event_projection_recovery_markers"]));
    await pools.fulfillment.query(`TRUNCATE ${names.join(", ")}`);
  }

  async function expectClean() {
    const store = createPostgresProjectionStore({ db: pools.fulfillment });
    expect(await store.listPoisonEvents!(`${projectionName}:ordering:v1`)).toEqual([]);
  }

  it("creates a new order's shipment, and none again when the order is projected again after a crash", async () => {
    const [first, second] = [await order(), await order()];
    await first.ready();
    await second.ready();
    await project();
    const created = await shipments(first.orderId);
    expect(created).toHaveLength(1);
    expect(await shipments(second.orderId)).toHaveLength(1);

    await writePages();
    await crash();
    await project();
    const replayed = await pools.fulfillment.query("SELECT status FROM fulfillment_order_sources");
    expect(replayed.rows).toEqual([{ status: "ready-for-fulfillment" }, { status: "ready-for-fulfillment" }]);
    expect(await shipments(first.orderId)).toEqual(created);
    expect(await shipments(second.orderId)).toHaveLength(1);
    await expectClean();
  });

  it("keeps the shipment an older release made when a crash empties the pages", async () => {
    const { orderId, ready } = await order();
    const older = await olderShipment(orderId);
    await writePages();
    await ready();
    await project();
    expect(await shipments(orderId)).toEqual([older]);

    await crash();
    await project();
    expect(await shipments(orderId)).toEqual([older]);
    await expectClean();
  });

  it("creates one shipment when several ready facts arrive before its page", async () => {
    const { orderId, ready } = await order();
    await ready();
    await ready();
    await project();
    expect(await pages()).toEqual([]);
    const created = await shipments(orderId);
    expect(created).toHaveLength(1);

    await ready();
    await project();
    expect(await shipments(orderId)).toEqual(created);

    await crash();
    await project();
    expect(await shipments(orderId)).toEqual(created);
    await expectClean();
  });

  it("counts a cancelled shipment as the order's shipment", async () => {
    const { orderId, append, ready } = await order();
    await ready();
    await project();
    await writePages();
    await append("ordering.order.cancelled", { orderId, cancelledAt: now, reason: "buyer-cancelled" });
    await project();
    const created = await shipments(orderId);
    await writePages();
    expect(await pages()).toEqual([{ shipment_id: created[0], status: "cancelled" }]);

    await crash();
    await ready();
    await project();
    expect(await shipments(orderId)).toEqual(created);
    await expectClean();
  });

  it("creates one shipment when two workers apply the same order", async () => {
    const orders = [];
    for (let index = 0; index < 5; index += 1) {
      const next = await order();
      await next.ready();
      await next.ready();
      orders.push(next.orderId);
    }
    // One of two unleased workers may lose a write to the other. It must not leave a second shipment behind.
    await Promise.allSettled([project(), project()]);
    await project();
    for (const orderId of orders) expect(await shipments(orderId)).toHaveLength(1);
    await expectClean();
  });

  it("has a valid index for finding an order's shipment", async () => {
    const { rows } = await pools.fulfillment.query<{ indexdef: string; indisvalid: boolean }>(
      `SELECT pg_get_indexdef(indexrelid) AS indexdef, indisvalid FROM pg_index
       WHERE indexrelid = 'fulfillment_shipment_created_order_idx'::regclass`,
    );
    expect(rows).toEqual([{ indexdef: expect.stringContaining("orderId"), indisvalid: true }]);
  });

  const states = async (orderId: string) => {
    const { rows } = await pools.fulfillment.query<{ stream_id: string; events: string }>(
      `SELECT made.stream_id, string_agg(replace(event.event_type, 'fulfillment.shipment.', ''), ',' ORDER BY event.stream_version) AS events
       FROM event_store_events made JOIN event_store_events event ON event.stream_id = made.stream_id
       WHERE made.event_type = 'fulfillment.shipment.created' AND made.payload->>'orderId' = $1
       GROUP BY made.stream_id, made.global_position ORDER BY made.global_position`,
      [orderId],
    );
    return rows.map((row) => row.events);
  };
  const cancelled = (orderId: string) => ({ orderId, cancelledAt: now, reason: "buyer-cancelled" });

  it("cancels a shipment whose page has not been written yet", async () => {
    const [{ orderId, append, ready }, other] = [await order(), await order()];
    await ready();
    await other.ready();
    await append("ordering.order.cancelled", cancelled(orderId));
    await project();
    expect(await pages()).toEqual([]);
    expect(await states(orderId)).toEqual(["created,cancelled"]);
    expect(await states(other.orderId)).toEqual(["created"]);
    await expectClean();
  });

  it("cancels the shipment when the cancellation arrives while the pages are being rebuilt, and only once", async () => {
    const { orderId, append, ready } = await order();
    await ready();
    await project();
    await writePages();
    await crash();
    await append("ordering.order.cancelled", cancelled(orderId));
    await project();
    expect(await pages()).toEqual([]);
    expect(await states(orderId)).toEqual(["created,cancelled"]);

    await writePages();
    await crash();
    await project();
    expect(await states(orderId)).toEqual(["created,cancelled"]);
    await expectClean();
  });

  it("cancels every shipment of the order that is not being packed, and tells the seller about one that is", async () => {
    const { orderId, append } = await order();
    const packing = await olderShipment(orderId);
    await olderShipment(orderId);
    await olderShipment(orderId);
    await services.shipments.commandHandler({
      streamId: `fulfillment.shipment-${packing}`,
      context,
      command: { type: "StartShipmentPacking", startedAt: now },
    });
    await append("ordering.order.cancelled", cancelled(orderId));
    await project();
    const expected = [
      "created,packing-started,cancellation-conflict-recorded",
      "created,cancelled",
      "created,cancelled",
    ];
    expect(await states(orderId)).toEqual(expected);

    await crash();
    await project();
    expect(await states(orderId)).toEqual(expected);
    await expectClean();
  });

  it("stops a shipment on a payment fraud warning before its page is written", async () => {
    const { orderId } = await order();
    const shipmentId = await olderShipment(orderId);
    const warning = {
      orderId,
      cancelledAt: now,
      reason: null,
      origin: "payment-fraud-warning" as const,
      context,
      sourceIdentity: {
        eventId: "evt_warning",
        streamId: "payments.payment-pay_1",
        streamVersion: 2,
        eventType: "payments.payment-fraud-warning-received",
      },
    };
    expect(await services.shipments.cancelShipmentForCancelledOrder(warning)).toEqual({ shipmentIds: [shipmentId] });
    expect(await services.shipments.cancelShipmentForCancelledOrder(warning)).toEqual({ shipmentIds: [] });
    expect(await states(orderId)).toEqual(["created,cancelled"]);
  });
});
