import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { module as authModule } from "@chase-sets/auth";
import {
  bootstrapContextDatabase,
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
import {
  createChannelsApiExternalChannelSaleRecorder,
  createChannelsWorkerExternalChannelSaleRecorder,
} from "@chase-sets/channels/server";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  eventCorePostgresSchemaSql,
  initializeConfigurationConsumer,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { module as inventoryModule } from "@chase-sets/inventory";
import {
  createInventoryExternalChannelSaleRecorderForPool,
  type RecordExternalChannelSale,
} from "@chase-sets/inventory/server";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for the external channel sale DB test in CI.");
const describeDb = databaseBaseUrl ? describe : describe.skip;
const names = ["inventory", "marketplace", "ordering"] as const;
const accountId = "acc_channel_seller";
const otherAccountId = "acc_channel_other";
const locationId = "loc_channel_shelf";
const cardId = "cat_channel_card";

type Way =
  | "added on its page"
  | "counted in"
  | "imported from a file"
  | "held for an order"
  | "sold on a channel before";
const ways: readonly Way[] = [
  "added on its page",
  "counted in",
  "imported from a file",
  "held for an order",
  "sold on a channel before",
];

// Stock goes in through the seller's own API and import job, and sales through the recorders the
// deployed worker and API build, so a sale always meets an item its own process did not write.
describeDb("a channel sale of stock its seller added", () => {
  let pools: Readonly<Record<(typeof names)[number], PgTransactionalPool>>;
  let services: ReturnType<typeof inventoryModule.createServices>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, names, "external_channel_sales");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await initializeConfigurationConsumer(pools.inventory, { storeId: "inventory", incarnation: "synthetic" });
    await pools.marketplace.query(eventCorePostgresSchemaSql);
    await initializeConfigurationConsumer(pools.marketplace, { storeId: "marketplace", incarnation: "synthetic" });
    await pools.ordering.query(eventCorePostgresSchemaSql);
    services = inventoryModule.createServices(pools.inventory, { stockReservationConsumerPool: pools.marketplace });
    await pools.inventory.query(
      `INSERT INTO inventory_storage_locations (storage_location_id,account_id,name,ship_from_code)
       VALUES ($1,$2,'Shelf','S1')`,
      [locationId, accountId],
    );
    await pools.inventory.query(
      "INSERT INTO inventory_catalog_items (catalog_item_id,title,status) VALUES ($1,'Card','active')",
      [cardId],
    );
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  /** What a signed-in person's request carries: Auth gives every session its one tenant. */
  function signedIn(account = accountId): EventStoreContext {
    return {
      tenantId: authModule.createServices(pools.inventory, {}).identity.bootstrapTenantId as never,
      audit: { performedByUserId: "usr_channel_seller" as never, forAccountId: account as never },
    };
  }

  async function post(path: string, body: unknown) {
    const app = new Hono<{ Variables: { actor: unknown; context: EventStoreContext } }>();
    app.use("*", async (c, next) => {
      c.set("actor", { accountId, roleKey: "owner", permissions: ["inventory.view", "inventory.manage"] });
      c.set("context", signedIn());
      await next();
    });
    for (const api of inventoryModule.buildApis(services)) app.route(api.mountPath, api.router as never);
    const response = await app.request(`/api/inventory${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Inventory-Mutation-Attempt": randomUUID() },
      body: JSON.stringify(body),
    });
    const answer = await response.text();
    expect(response.status, answer).toBeLessThan(300);
    return JSON.parse(answer) as Record<string, unknown>;
  }

  const project = () =>
    drainContextRuntime(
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

  async function addItem() {
    const item = await post("/items", {
      catalogItemId: cardId,
      selectedOptions: [],
      storageLocationId: locationId,
      totalQuantity: 5,
    });
    return String(item.id);
  }

  async function stocked(way: Way): Promise<string> {
    if (way === "counted in") {
      const { lines } = await post("/stock-intake", {
        storageLocationId: locationId,
        lines: [{ catalogItemId: cardId, selectedOptions: [], quantity: 5 }],
      });
      return (lines as { itemId: string }[])[0]!.itemId;
    }
    if (way === "imported from a file") {
      const claim = { claimOwnerId: "synthetic-import-worker", claimTtlMs: 30_000 };
      const { batchId } = await post("/import-batches", {
        sourceKey: "native-csv",
        defaultStorageLocationId: locationId,
        csvText: `catalogItemId,totalQuantity\n${cardId},5`,
      });
      while (await services.importBatches.processNextImportBatchJob(claim));
      await post(`/import-batches/${String(batchId)}/commit`, {});
      while (await services.importBatches.processNextImportBatchJob(claim));
      const rows = await pools.inventory.query<{ item: string | null }>(
        "SELECT committed_inventory_item_id AS item FROM inventory_import_batch_rows",
      );
      expect(rows.rows).toEqual([{ item: expect.any(String) }]);
      return rows.rows[0]!.item!;
    }
    const itemId = await addItem();
    if (way === "held for an order") await order(itemId);
    // Channel sales were once stored under the Channels process that recorded them.
    if (way === "sold on a channel before") {
      await append(itemId, 1, "tnt_channels_worker", { itemId, quantityDelta: 1, reason: "Found one more" });
      await append(itemId, 2, "tnt_channels_api", { itemId, quantityDelta: -1, reason: "External channel sale" });
    }
    return itemId;
  }

  async function order(itemId: string) {
    await project();
    const orderId = "ord_channel_buyer";
    await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
      streamId: `ordering.order-${orderId}`,
      expectedVersion: "no_stream",
      context: signedIn("acc_channel_buyer"),
      events: [
        {
          eventType: "ordering.order.created",
          payload: {
            orderId,
            reservationRequests: [
              {
                reservationRequestId: "rsv_channel_buyer",
                inventoryItemId: itemId,
                sellerAccountId: accountId,
                quantity: 1,
              },
            ],
          },
        },
      ],
    });
    const subscription = (inventoryModule.buildSubscriptions?.(services) ?? []).find(
      (candidate) => candidate.subscriptionName === "inventory.order-reservation-workflow",
    );
    await drainContextRuntime({
      subscriptionRunners: [createSubscriptionRunner("inventory", pools.inventory, pools.ordering, subscription!)],
    });
    expect((await services.reservations.getReservationState("rsv_channel_buyer")).status).toBe("confirmed");
  }

  const append = (itemId: string, version: number, tenantId: string, payload: Record<string, unknown>) =>
    createPostgresEventStore({ pool: pools.inventory }).appendToStream({
      streamId: `inventory.item-${itemId}`,
      expectedVersion: version,
      context: { ...signedIn(), tenantId: tenantId as never },
      events: [{ eventType: "inventory.item.adjusted", payload: payload as never }],
    });

  const recorders: Readonly<Record<"worker" | "API", () => RecordExternalChannelSale>> = {
    worker: () => createChannelsWorkerExternalChannelSaleRecorder(pools.inventory, pools.marketplace),
    API: () =>
      createChannelsApiExternalChannelSaleRecorder((context) =>
        createInventoryExternalChannelSaleRecorderForPool(pools.inventory, context, pools.marketplace),
      ),
  };
  const sale = (inventoryItemId: string, line: string, account = accountId) => ({
    accountId: account,
    inventoryItemId,
    storageLocationId: locationId,
    saleKey: {
      version: "v1" as const,
      providerKey: "synthetic-channel",
      sellerEnvironmentLineage: "sandbox-test",
      orderLineIdentity: `order:${line}`,
    },
    requestedQuantity: 1,
    connectionAuditReference: "connection-1",
  });

  /** What the item's own history leaves in stock, and how many channel sales are stored. */
  async function stock(itemId: string) {
    const { rows } = await pools.inventory.query<{ total: number; sales: number }>(
      `SELECT
        (SELECT sum(coalesce((payload->>'totalQuantity')::int,0)+coalesce((payload->>'quantityDelta')::int,0))::int
         FROM event_store_events WHERE stream_id=$1) AS total,
        (SELECT count(*)::int FROM event_store_events
         WHERE event_type='inventory.external-channel-sale.recorded') AS sales`,
      [`inventory.item-${itemId}`],
    );
    return rows[0]!;
  }

  it.each(ways.flatMap((way) => (["worker", "API"] as const).map((process) => [way, process] as const)))(
    "takes one unit off an item %s when the %s records it, and leaves it editable",
    async (way, process) => {
      const itemId = await stocked(way);
      const record = recorders[process]();
      for (let time = 0; time < 2; time += 1)
        await expect(record(sale(itemId, "first"))).resolves.toMatchObject({
          status: "committed",
          sale: { appliedQuantity: 1, refusedQuantity: 0 },
        });
      expect(await stock(itemId)).toEqual({ total: 4, sales: 1 });
      await post(`/items/${itemId}/adjustments`, { quantityDelta: 3, reason: "Found more" });
      await post(`/items/${itemId}/adjustments`, { quantityDelta: -1, reason: "Damaged" });
      await expect(record(sale(itemId, "second"))).resolves.toMatchObject({ status: "committed" });
      expect(await stock(itemId)).toEqual({ total: 5, sales: 2 });
    },
  );

  it("records a sale once after an earlier attempt was refused", async () => {
    const itemId = await addItem();
    const command = sale(itemId, "waiting");
    const earlier = createInventoryExternalChannelSaleRecorderForPool(
      pools.inventory,
      { ...signedIn(), tenantId: "tnt_channels_worker" as never },
      pools.marketplace,
    );
    for (let time = 0; time < 2; time += 1) await expect(earlier(command)).rejects.toThrow("stock history");
    expect(await stock(itemId)).toEqual({ total: 5, sales: 0 });
    const evidence = async () =>
      (await pools.inventory.query("SELECT status FROM event_owner_stream_inbound_evidence")).rows;
    expect(await evidence()).toEqual([{ status: "PENDING" }]);
    for (const process of ["worker", "API", "worker"] as const)
      await expect(recorders[process]()(command)).resolves.toMatchObject({ status: "committed" });
    expect(await stock(itemId)).toEqual({ total: 4, sales: 1 });
    expect(await evidence()).toEqual([{ status: "APPLIED" }]);
  });

  it.each(["worker", "API"] as const)("refuses another account's item and holds through the %s", async (process) => {
    const itemId = await addItem();
    const record = recorders[process]();
    await expect(record(sale(itemId, "foreign", otherAccountId))).rejects.toThrow();
    expect(await stock(itemId)).toEqual({ total: 5, sales: 0 });
    await createPostgresEventStore({ pool: pools.inventory }).appendToStream({
      streamId: "inventory.hold-hld_channel_other",
      expectedVersion: "no_stream",
      context: signedIn(otherAccountId),
      events: [
        {
          eventType: "inventory.hold.placed",
          payload: {
            holdId: "hld_channel_other",
            accountId: otherAccountId,
            itemId,
            quantity: 1,
            reason: "Synthetic",
            notes: null,
            purpose: "manual",
            sourceRef: null,
            expiresAt: null,
          },
        },
      ],
    });
    await expect(record(sale(itemId, "foreign-hold"))).rejects.toThrow("stock history");
    expect(await stock(itemId)).toEqual({ total: 5, sales: 0 });
  });

  it.each(["tnt_other", "tnt_marketplace_system"])(
    "refuses an item with a change stored under %s",
    async (tenantId) => {
      const itemId = await addItem();
      await append(itemId, 1, tenantId, { itemId, quantityDelta: 1, reason: "Synthetic" });
      await expect(recorders.worker()(sale(itemId, "unknown-writer"))).rejects.toThrow("stock history");
      expect(await stock(itemId)).toEqual({ total: 6, sales: 0 });
    },
  );
});
