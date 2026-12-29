import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { errorHandler } from "@chase-sets/platform-runtime/error-handler";
import { buildInventoryApi, type InventoryApiEnv } from "../../../api";
import { module as inventoryModule } from "../../..";
import { channelStockAllocationStreamId } from "../domain/allocation";
import { buildInventoryChannelStockAllocationProjectionHandlers } from "../read-model/projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for Inventory Channel Stock Allocation DB tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;

type Seller = "a" | "b";
const contextOf = (seller: Seller) =>
  ({
    tenantId: `tnt_${seller}`,
    audit: { performedByUserId: `usr_${seller}`, forAccountId: `acc_${seller}` },
  }) as unknown as EventStoreContext;

describeDb("whose item a Channel Stock Allocation is for", () => {
  let pools: Readonly<Record<"inventory", PgTransactionalPool>>;
  let eventStore: ReturnType<typeof createPostgresEventStore>;
  let services: ReturnType<typeof inventoryModule.createServices>;
  let app: Hono<InventoryApiEnv>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, ["inventory"], "allocation_item");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  afterAll(async () => closeMultiContextTestPools(pools));
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    eventStore = createPostgresEventStore({ pool: pools.inventory });
    services = inventoryModule.createServices(pools.inventory, {});
    app = new Hono<InventoryApiEnv>();
    app.onError(errorHandler);
    app.use("*", async (c, next) => {
      const seller = c.req.header("X-Test-Seller") as Seller;
      c.set("actor", {
        accountId: `acc_${seller}`,
        roleKey: "owner",
        permissions: ["inventory.view", "inventory.manage"],
      });
      c.set("context", contextOf(seller));
      await next();
    });
    app.route("/", buildInventoryApi(services));
    await eventStore.appendToStream({
      streamId: "inventory.item-inv_a",
      expectedVersion: "no_stream",
      events: [
        {
          eventType: "inventory.item.created",
          payload: {
            itemId: "inv_a",
            accountId: "acc_a",
            catalogItemId: "cat_card",
            productId: "cat_card",
            selectedOptions: [],
            gradedCard: null,
            storageLocationId: "loc_a",
            totalQuantity: 5,
          },
        },
      ],
      context: contextOf("a"),
    });
  });

  const request = async (seller: Seller, itemId: string, body?: Readonly<Record<string, unknown>>) => {
    const response = await app.request(`/items/${itemId}/channel-stock-allocation`, {
      method: body ? "PUT" : "GET",
      headers: {
        "Content-Type": "application/json",
        "Inventory-Mutation-Attempt": randomUUID(),
        "X-Test-Seller": seller,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const units = (count: number, expectedRevision: number) => ({
    mode: "partitioned",
    partitions: [{ channelConnectionId: "connection-1", units: count }],
    expectedRevision,
  });
  const allocations = async () =>
    (
      await pools.inventory.query<{ stream_id: string; account: string }>(
        `SELECT stream_id, payload ->> 'accountId' AS account FROM event_store_events
         WHERE event_type = 'inventory.channel-stock-allocation.set' ORDER BY stream_id, stream_version`,
      )
    ).rows;
  /** Stores an allocation directly, without the checks of the command. */
  const storedBy = async (seller: Seller, expectedVersion: number | "no_stream", count = 1) => {
    const setAt = "2026-09-11T18:00:00.000Z";
    await eventStore.appendToStream({
      streamId: channelStockAllocationStreamId("inv_a"),
      expectedVersion,
      events: [
        {
          eventType: "inventory.channel-stock-allocation.set",
          payload: {
            eventVersion: 1,
            accountId: `acc_${seller}`,
            inventoryItemId: "inv_a",
            mode: "partitioned",
            partitions: [{ channelConnectionId: "connection-9", units: count }],
            setAt,
          },
          occurredAt: setAt as never,
        },
      ],
      context: contextOf(seller),
    });
  };
  /** Writes the stored allocations to the page's row, in order. */
  const project = async () => {
    const handlers = buildInventoryChannelStockAllocationProjectionHandlers(pools.inventory);
    const streamId = channelStockAllocationStreamId("inv_a");
    for (const event of await eventStore.readStream({ streamId })) {
      await handlers["inventory.channel-stock-allocation.set"]!(
        buildTransportEvent("inventory.channel-stock-allocation.set", event.payload as never, {
          streamId,
          streamVersion: event.streamVersion,
        }),
      );
    }
  };
  const notFound = {
    status: 400,
    body: { error: { code: "validation_failed", message: "Inventory item not found." } },
  };

  it("answers for an item the account does not have as for one that does not exist, and stores nothing", async () => {
    expect(await request("a", "inv_none", units(2, 0))).toMatchObject(notFound);
    expect(await request("b", "inv_a", units(2, 0))).toMatchObject(notFound);
    expect(await allocations()).toEqual([]);

    expect(await request("a", "inv_a", units(2, 0))).toMatchObject({
      status: 200,
      body: { allocation: { accountId: "acc_a", revision: 1, partitions: [{ units: 2 }] } },
    });
    expect(await request("b", "inv_a", units(4, 1))).toMatchObject(notFound);
    expect(await allocations()).toEqual([{ stream_id: channelStockAllocationStreamId("inv_a"), account: "acc_a" }]);
  });

  it("passes over entries that name another account before the item's own first allocation", async () => {
    await storedBy("b", "no_stream");
    await storedBy("b", 1, 3);
    await project();
    const absent = { mode: "shared-pool", partitions: [], revision: 0, setAt: null };
    expect(await request("a", "inv_a")).toMatchObject({ status: 200, body: { allocation: absent } });
    expect(
      await services.channelStockAllocations.readAuthoritative({ accountId: "acc_a", inventoryItemId: "inv_a" }),
    ).toMatchObject(absent);

    expect(await request("a", "inv_a", units(2, 0))).toMatchObject({
      status: 200,
      body: { allocation: { accountId: "acc_a", revision: 3, partitions: [{ units: 2 }] } },
    });
    await project();
    expect(await request("a", "inv_a")).toMatchObject({
      body: { allocation: { accountId: "acc_a", revision: 3, partitions: [{ units: 2 }] } },
    });
    expect(await request("a", "inv_a", units(4, 0))).toMatchObject({
      status: 409,
      body: { error: { code: "channel-stock-allocation-revision-conflict", actualRevision: 3 } },
    });
    expect(await request("a", "inv_a", units(4, 3))).toMatchObject({
      status: 200,
      body: { allocation: { revision: 4, partitions: [{ units: 4 }] } },
    });
  });

  it("still refuses a history where another account's allocation follows the item's own", async () => {
    await storedBy("a", "no_stream");
    await storedBy("b", 1);
    expect(await request("a", "inv_a", units(2, 2))).toMatchObject({
      status: 409,
      body: { error: { code: "channel-stock-allocation-history-invalid", eventIndex: 1 } },
    });
    expect(await allocations()).toHaveLength(2);
  });
});
