import { randomUUID } from "node:crypto";
import { withInventoryMutationAttempt } from "../../support/runtime-support/mutation-attempt";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import type { BcApiEntry, BcApiModule } from "@chase-sets/bounded-context-module";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  type ContextProjectionGroup,
  type ContextSubscriptionRunner,
  drainContextProcesses,
  type MountedContextRuntimeEntry,
  resolveModuleProjectionGroups,
  resolveModuleSubscriptions,
  syncContextProjectionGroups,
} from "@chase-sets/bounded-context-runtime";
import {
  createMultiContextTestSnapshots,
  resetMultiContextTestSchemas,
  type MultiContextTestSnapshots,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, escapeLikePattern, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { catalogSeedIds } from "@chase-sets/catalog-seed";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { demoIdentitySeedIds } from "@chase-sets/identity-seed";
import { inventorySeedIds } from "@chase-sets/inventory/seed-support/ids";
import { module as catalogModule } from "@chase-sets/catalog";
import { type InventoryApiEnv, buildInventoryApi } from "../../api";
import { InventoryDomainError } from "../../support/runtime-support/common";
import {
  claimInventoryAdjustmentIdempotency,
  completeInventoryAdjustmentIdempotency,
  releaseInventoryAdjustmentIdempotency,
} from "../../support/runtime-support/inventory-adjustment-idempotency";
import { createInventoryServices } from "../../support/runtime-support/services";
import { reserveOrderInventoryRequest } from "../../features/reservations/api/order-reservation-workflow";
import { buildInventoryItemLedgerProjectionHandlers } from "../../features/inventory-items/read-model/ledger-projection";
import { module as inventoryModule } from "../..";

const NO_API_ENTRIES: readonly BcApiEntry[] = [];

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
type InventoryAcceptanceContextName = "catalog" | "ordering" | "inventory";
type InventoryAcceptanceRuntime = {
  mountedContexts: readonly MountedContextRuntimeEntry[];
  subscriptionRunners: readonly ContextSubscriptionRunner[];
  projectionGroups: readonly ContextProjectionGroup[];
};

const orderingSourceModule = {
  contextName: "ordering",
  routePrefix: "/api/marketplace",
  streamPrefix: "ordering.",
  schemaSql: "",
  apiMounts: [],
  createServices: () => ({}),
  buildApis: () => NO_API_ENTRIES,
} satisfies BcApiModule<Record<string, never>, PgTransactionalPool, Record<string, never>>;

function requireDatabaseBaseUrl(): string {
  if (!databaseBaseUrl) {
    throw new Error("TEST_DATABASE_URL is required for database-backed inventory tests.");
  }

  return databaseBaseUrl;
}

const inventoryContext: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_inventory" as never,
  },
};

const shipFromAddress = {
  name: "Test Inventory",
  line1: "100 Test Lane",
  line2: null,
  city: "Chicago",
  state: "IL",
  postalCode: "60601",
  country: "US",
  phone: "3125550100",
  email: "inventory@example.test",
};

async function countEvents(pool: PgTransactionalPool, prefix: string) {
  const result = await pool.query(
    "SELECT COUNT(*) AS count FROM event_store_events WHERE stream_id LIKE $1 ESCAPE '\\'",
    [`${escapeLikePattern(prefix)}%`],
  );

  return Number(result.rows[0]?.count ?? 0);
}

async function countStreamEvents(pool: PgTransactionalPool, streamId: string) {
  const result = await pool.query("SELECT COUNT(*) AS count FROM event_store_events WHERE stream_id = $1", [streamId]);

  return Number(result.rows[0]?.count ?? 0);
}

async function countStreamEventsByType(pool: PgTransactionalPool, streamId: string, eventType: string) {
  const result = await pool.query(
    "SELECT COUNT(*) AS count FROM event_store_events WHERE stream_id = $1 AND event_type = $2",
    [streamId, eventType],
  );

  return Number(result.rows[0]?.count ?? 0);
}

describe("inventory api", () => {
  let snapshots: MultiContextTestSnapshots<InventoryAcceptanceContextName> | undefined;
  let pools: Readonly<Record<InventoryAcceptanceContextName, PgTransactionalPool>>;
  let subscriptionRunners: ReturnType<typeof resolveModuleSubscriptions>;
  let runtime: InventoryAcceptanceRuntime;
  let services: ReturnType<typeof createInventoryServices>;
  let app: Hono<InventoryApiEnv>;

  beforeAll(async () => {
    snapshots = await createMultiContextTestSnapshots(requireDatabaseBaseUrl(), "inventory_acceptance", {
      catalog: async (pool) => {
        await bootstrapContextDatabase(catalogModule, pool);
        await catalogModule.seed?.(pool);
      },
      ordering: (pool) => bootstrapContextDatabase(orderingSourceModule, pool),
      inventory: (pool) => bootstrapContextDatabase(inventoryModule, pool),
    });
  }, 120_000);

  beforeEach(async () => {
    pools = await snapshots!.restore();
    const catalogServices = catalogModule.createServices(createProjectionAwarePool(pools.catalog), {});
    services = createInventoryServices(pools.inventory);
    runtime = {
      mountedContexts: [
        {
          contextName: "catalog",
          module: catalogModule,
          services: catalogServices,
          pool: pools.catalog,
          projectionHandlerSets: catalogModule.projectionHandlerSets?.(catalogServices) ?? [],
        },
        {
          contextName: "ordering",
          mountRole: "source-only",
          module: orderingSourceModule,
          services: {},
          pool: pools.ordering,
          projectionHandlerSets: [],
        },
        {
          contextName: "inventory",
          module: inventoryModule,
          services,
          pool: pools.inventory,
          projectionHandlerSets: inventoryModule.projectionHandlerSets?.(services) ?? [],
        },
      ] as const,
      subscriptionRunners: [],
      projectionGroups: [],
    };
    subscriptionRunners = resolveModuleSubscriptions(runtime.mountedContexts);
    runtime.subscriptionRunners = subscriptionRunners;
    runtime.projectionGroups = resolveModuleProjectionGroups(runtime.mountedContexts, subscriptionRunners);
    app = new Hono<InventoryApiEnv>();
    app.onError((error, c) => {
      if (error instanceof InventoryDomainError) {
        return c.json({ error: error.message }, 400);
      }

      console.error(error);
      return c.json(
        {
          error: {
            code: "internal_error",
            message: "Internal server error.",
          },
        },
        500,
      );
    });
    app.use("/api/inventory/*", async (c, next) => {
      c.set("actor", {
        accountId: "acc_inventory",
        roleKey: "owner",
        permissions: ["inventory.view", "inventory.manage"],
      });
      c.set("context", inventoryContext);
      await next();
    });
    app.use("/api/inventory/*", async (c, next) => {
      await next();

      if (c.req.method !== "GET" && c.req.method !== "HEAD") {
        await drainContextProcesses({
          subscriptionRunners,
        });
      }
    });
    app.route("/api/inventory", buildInventoryApi(services));
    await syncContextProjectionGroups(runtime, "inventory", { requiredOnly: true });
  }, 120_000);

  afterAll(async () => snapshots?.close());

  it("creates inventory items, places holds, releases holds, and projects availability", async () => {
    const locationResponse = await app.request("/api/inventory/storage-locations", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "North shelf",
        description: "Singles",
        shipFromCode: "CHI-WH-1",
        shipFromAddress,
      }),
    });
    expect(locationResponse.status).toBe(201);
    const locationBody = await locationResponse.json();

    const itemResponse = await app.request("/api/inventory/items", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        catalogItemId: catalogSeedIds.items.charizardBaseSet,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: locationBody.id,
        totalQuantity: 10,
        acquisitionCostAmount: "4.50",
        acquisitionCostCurrencyCode: "USD",
      }),
    });
    expect(itemResponse.status).toBe(201);
    const itemBody = await itemResponse.json();

    const adjustmentResponse = await app.request(`/api/inventory/items/${itemBody.id}/adjustments`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        quantityDelta: 2,
        reason: "Found in back stock",
        reasonCode: "found",
        note: "Counted by the owner",
      }),
    });
    expect(adjustmentResponse.status).toBe(200);
    const operatorLedger = await pools.inventory.query<{ reason_code: string | null; note: string | null }>(
      `SELECT reason_code, note
       FROM inventory_item_ledger
       WHERE item_id = $1 AND kind = 'adjusted'
       ORDER BY stream_version DESC
       LIMIT 1`,
      [itemBody.id],
    );
    expect(operatorLedger.rows).toEqual([{ reason_code: "found", note: "Counted by the owner" }]);

    const mistypedDate = await app.request(`/api/inventory/items/${itemBody.id}/adjustments`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({ quantityDelta: 1, reason: "Intake", acquisitionOccurredAt: "0026-09-01T00:00:00Z" }),
    });
    expect(mistypedDate.status).toBe(400);
    expect(await mistypedDate.json()).toMatchObject({ error: "Purchase date is before 1900. Check the year." });

    const holdResponse = await app.request(`/api/inventory/items/${itemBody.id}/holds`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        quantity: 3,
        reason: "Checkout hold",
        notes: "Cart",
      }),
    });
    expect(holdResponse.status).toBe(201);
    const holdBody = await holdResponse.json();

    const listResponse = await app.request("/api/inventory/items");
    expect(listResponse.status).toBe(200);
    const listBody = await listResponse.json();
    expect(listBody.items).toHaveLength(1);
    expect(listBody.items[0]).toMatchObject({
      product_summary: "Form: Raw | Condition: Near Mint",
      total_quantity: 12,
      held_quantity: 3,
      available_quantity: 9,
    });

    const detailResponse = await app.request(`/api/inventory/items/${itemBody.id}`);
    expect(detailResponse.status).toBe(200);
    const detailBody = await detailResponse.json();
    expect(detailBody.holds).toHaveLength(1);
    expect(detailBody.holds[0]).toMatchObject({
      hold_id: holdBody.id,
      status: "active",
    });

    const releaseResponse = await app.request(`/api/inventory/holds/${holdBody.id}/release`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(releaseResponse.status).toBe(200);

    const updatedDetailResponse = await app.request(`/api/inventory/items/${itemBody.id}`);
    const updatedDetailBody = await updatedDetailResponse.json();
    expect(updatedDetailBody).toMatchObject({
      held_quantity: 0,
      available_quantity: 12,
    });
    expect(updatedDetailBody.holds[0].status).toBe("released");
  });

  it("converges fresh and migrated ledger reason columns and keeps a second boot steady", async () => {
    const fresh = await pools.inventory.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'inventory_item_ledger'
         AND column_name IN ('reason_code', 'note')
       ORDER BY column_name`,
    );
    expect(fresh.rows).toEqual([{ column_name: "note" }, { column_name: "reason_code" }]);

    await pools.inventory.query("ALTER TABLE inventory_item_ledger DROP COLUMN reason_code, DROP COLUMN note");
    await pools.inventory.query(
      "DELETE FROM bounded_context_schema_migrations WHERE migration_id = '20260819_inventory_item_ledger_adjustment_reason'",
    );
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    const migrated = await pools.inventory.query<{ column_name: string }>(
      `SELECT column_name
       FROM information_schema.columns
       WHERE table_schema = current_schema()
         AND table_name = 'inventory_item_ledger'
         AND column_name IN ('reason_code', 'note')
       ORDER BY column_name`,
    );
    expect(migrated.rows).toEqual(fresh.rows);

    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    const migration = await pools.inventory.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM bounded_context_schema_migrations
       WHERE migration_id = '20260819_inventory_item_ledger_adjustment_reason'`,
    );
    expect(migration.rows).toEqual([{ count: "1" }]);
  });

  it("isolates legacy adjusted fallback from hold and restock rows without rewriting stored data", async () => {
    const location = await services.storageLocations.createStorageLocation(
      {
        accountId: "acc_inventory" as never,
        name: "Legacy ledger shelf",
        shipFromCode: "CHI-LEGACY",
        shipFromAddress,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });
    const item = await services.items.createItem(
      {
        accountId: "acc_inventory" as never,
        catalogItemId: catalogSeedIds.items.charizardBaseSet,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: location.storageLocationId,
        totalQuantity: 5,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });
    await services.items.adjustItem(
      {
        accountId: "acc_inventory",
        itemId: item.itemId,
        quantityDelta: 1,
        reason: "Legacy shelf correction",
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    const hold = await services.holds.createHold(
      {
        accountId: "acc_inventory" as never,
        itemId: item.itemId,
        quantity: 1,
        reason: "Legacy manual hold",
        purpose: "manual",
        sourceRef: null,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });
    await services.holds.releaseHold(
      { accountId: "acc_inventory", holdId: hold.holdId, releaseReason: "manual" },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    const pending = await services.restockDecisions.markPending(
      {
        accountId: "acc_inventory",
        orderId: "ord_legacy_ledger",
        itemId: item.itemId,
        quantity: 1,
        reservationRequestId: "rsv_legacy_ledger",
        source: "shipment-returned",
        pendingAt: "2026-08-19T00:00:00.000Z",
      },
      inventoryContext,
    );
    await services.restockDecisions.recordDecision(
      {
        accountId: "acc_inventory",
        decisionId: pending.decisionId,
        expectedVersion: pending.version,
        outcome: "written-off",
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    const physicalRows = await pools.inventory.query<{
      kind: string;
      reason: string;
      reason_code: string | null;
      note: string | null;
      stream_id: string;
      stream_version: string | number;
    }>(
      `SELECT kind, reason, reason_code, note, stream_id, stream_version
       FROM inventory_item_ledger
       WHERE item_id = $1
         AND kind IN ('adjusted', 'hold-released', 'restock-decision')
       ORDER BY kind`,
      [item.itemId],
    );
    expect(physicalRows.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "adjusted", reason: "Legacy shelf correction", reason_code: null }),
        expect.objectContaining({ kind: "hold-released", reason: "manual", reason_code: null }),
        expect.objectContaining({ kind: "restock-decision", reason: "written-off", reason_code: null }),
      ]),
    );

    const detail = await services.items.getItem(item.itemId, "acc_inventory");
    expect(detail?.ledger).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "adjusted", reason: "Legacy shelf correction", reason_code: "correction" }),
        expect.objectContaining({ kind: "hold-released", reason: "manual", reason_code: null }),
        expect.objectContaining({ kind: "restock-decision", reason: "written-off", reason_code: null }),
      ]),
    );
    const legacyAdjustment = physicalRows.rows.find((row) => row.kind === "adjusted")!;
    const ledgerCountBefore = await pools.inventory.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM inventory_item_ledger WHERE item_id = $1",
      [item.itemId],
    );
    await buildInventoryItemLedgerProjectionHandlers(pools.inventory)["inventory.item.adjusted"]!(
      buildTransportEvent(
        "inventory.item.adjusted",
        { itemId: item.itemId, quantityDelta: 1, reason: "Legacy shelf correction", sourceRef: null },
        {
          id: "evt_legacy_adjustment_replay",
          streamId: legacyAdjustment.stream_id,
          streamVersion: Number(legacyAdjustment.stream_version),
          globalPosition: "999999",
          tenantId: "tnt_test",
          audit: { performedByUserId: "usr_test", forAccountId: "acc_inventory" },
          timing: { occurredAt: "2026-08-19T00:00:00.000Z", recordedAt: "2026-08-19T00:00:01.000Z" },
        },
      ),
    );
    const ledgerCountAfter = await pools.inventory.query<{ count: string }>(
      "SELECT COUNT(*)::text AS count FROM inventory_item_ledger WHERE item_id = $1",
      [item.itemId],
    );
    expect(ledgerCountAfter.rows).toEqual(ledgerCountBefore.rows);
    const physicalAfterReadAndReplay = await pools.inventory.query<{ reason_code: string | null }>(
      "SELECT reason_code FROM inventory_item_ledger WHERE item_id = $1 AND kind = 'adjusted'",
      [item.itemId],
    );
    expect(physicalAfterReadAndReplay.rows).toEqual([{ reason_code: null }]);
  });

  it("rolls back the order hold when reservation confirmation loses the dual append race", async () => {
    const location = await services.storageLocations.createStorageLocation(
      {
        accountId: "acc_inventory" as never,
        name: "Atomic shelf",
        shipFromCode: "CHI-ATOMIC",
        shipFromAddress,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({
      subscriptionRunners,
    });

    const item = await services.items.createItem(
      {
        accountId: "acc_inventory" as never,
        catalogItemId: catalogSeedIds.items.charizardBaseSet,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: location.storageLocationId,
        totalQuantity: 1,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({
      subscriptionRunners,
    });

    const eventStore = createPostgresEventStore({ pool: pools.inventory });
    const reservationRequestId = "rsv_atomic_rollback";
    const holdStreamId = `inventory.hold-hld_order_reservation_${reservationRequestId}`;
    const reservationStreamId = `inventory.reservation-${reservationRequestId}`;
    const planConfirmation = services.reservations.planConfirmation;

    await expect(
      reserveOrderInventoryRequest(
        {
          holds: services.holds,
          reservations: {
            ...services.reservations,
            planConfirmation: async (params, context) => {
              const plan = await planConfirmation(params, context);
              await eventStore.appendToStream({
                streamId: reservationStreamId,
                expectedVersion: "no_stream",
                context,
                events: [
                  {
                    eventType: "inventory.reservation.rejected",
                    payload: {
                      reservationRequestId,
                      orderId: params.orderId,
                      sellerAccountId: params.sellerAccountId,
                      inventoryItemId: params.inventoryItemId,
                      quantity: params.quantity,
                      reason: "simulated competing resolution",
                    },
                  },
                ],
              });
              return plan;
            },
          },
          appendToStreams: services.appendToStreams,
        },
        {
          orderId: "ord_atomic_rollback",
          request: {
            reservationRequestId,
            sellerAccountId: "acc_inventory",
            inventoryItemId: item.itemId,
            quantity: 1,
          },
          context: inventoryContext,
        },
      ),
    ).rejects.toMatchObject({
      projectionFailureKind: "transient",
      cause: { code: "concurrency_conflict" },
    });

    await expect(countStreamEvents(pools.inventory, holdStreamId)).resolves.toBe(0);
    await expect(countStreamEvents(pools.inventory, reservationStreamId)).resolves.toBe(1);
  });

  it("converts checkout holds without opening an interleaved placement window", async () => {
    const location = await services.storageLocations.createStorageLocation(
      {
        accountId: "acc_inventory" as never,
        name: "Checkout conversion shelf",
        shipFromCode: "CHI-CONVERT",
        shipFromAddress,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    const item = await services.items.createItem(
      {
        accountId: "acc_inventory" as never,
        catalogItemId: catalogSeedIds.items.charizardBaseSet,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: location.storageLocationId,
        totalQuantity: 1,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    const checkoutHoldId = "hld_checkout_conversion_atomic" as never;
    await services.holds.createHold(
      {
        holdId: checkoutHoldId,
        accountId: "acc_inventory" as never,
        itemId: item.itemId,
        quantity: 1,
        reason: "Checkout reservation",
        notes: null,
        purpose: "checkout",
        sourceRef: {
          checkoutSessionId: "chk_conversion_atomic" as never,
          lineKey: "cli_conversion_atomic",
        },
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    await expect(services.items.getItem(item.itemId, "acc_inventory")).resolves.toMatchObject({
      held_quantity: 1,
      available_quantity: 0,
    });

    const conversion = reserveOrderInventoryRequest(services, {
      orderId: "ord_checkout_conversion_atomic",
      request: {
        reservationRequestId: "rsv_checkout_conversion_atomic",
        sellerAccountId: "acc_inventory",
        inventoryItemId: item.itemId,
        quantity: 1,
        holdId: checkoutHoldId,
      },
      context: inventoryContext,
    });
    const competingPlacement = services.holds.createHold(
      {
        holdId: "hld_order_competing_checkout_conversion" as never,
        accountId: "acc_inventory" as never,
        itemId: item.itemId,
        quantity: 1,
        reason: "Competing order commitment",
        notes: null,
        purpose: "order",
        sourceRef: {
          orderId: "ord_competing_checkout_conversion",
          reservationRequestId: "rsv_competing_checkout_conversion",
        },
        expiresAt: null,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    const [conversionResult, competingPlacementResult] = await Promise.allSettled([conversion, competingPlacement]);

    expect(conversionResult.status).toBe("fulfilled");
    expect(competingPlacementResult.status).toBe("rejected");
    if (competingPlacementResult.status === "rejected") {
      expect(competingPlacementResult.reason).toMatchObject({
        kind: "insufficient-available-quantity",
      });
    }

    await drainContextProcesses({ subscriptionRunners });

    await expect(services.holds.getHold(checkoutHoldId, "acc_inventory")).resolves.toMatchObject({
      hold_id: checkoutHoldId,
      status: "active",
      purpose: "order",
      source_ref: {
        orderId: "ord_checkout_conversion_atomic",
        reservationRequestId: "rsv_checkout_conversion_atomic",
      },
      expires_at: null,
    });
    const convertedItem = await services.items.getItem(item.itemId, "acc_inventory");
    expect(convertedItem).toMatchObject({
      held_quantity: 1,
      available_quantity: 0,
    });
    expect(convertedItem?.holds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hold_id: checkoutHoldId,
          status: "active",
          purpose: "order",
        }),
      ]),
    );
    await expect(
      countStreamEventsByType(pools.inventory, `inventory.hold-${checkoutHoldId}`, "inventory.hold.converted"),
    ).resolves.toBe(1);
    await expect(
      countStreamEvents(pools.inventory, "inventory.hold-hld_order_competing_checkout_conversion"),
    ).resolves.toBe(0);
    await expect(
      countStreamEvents(pools.inventory, "inventory.reservation-rsv_checkout_conversion_atomic"),
    ).resolves.toBe(1);
  });

  it("reserves free stock for an order whose checkout hold has expired, was used, keeps other stock or never existed", async () => {
    const location = await services.storageLocations.createStorageLocation(
      {
        accountId: "acc_inventory" as never,
        name: "Ended checkout hold shelf",
        shipFromCode: "CHI-ENDED",
        shipFromAddress,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });
    const item = await services.items.createItem(
      {
        accountId: "acc_inventory" as never,
        catalogItemId: catalogSeedIds.items.pikachuJungle,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: location.storageLocationId,
        totalQuantity: 6,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    for (const holdId of ["hld_checkout_ended", "hld_checkout_used", "hld_checkout_other"]) {
      await services.holds.createHold(
        {
          holdId: holdId as never,
          accountId: "acc_inventory" as never,
          itemId: item.itemId,
          quantity: holdId === "hld_checkout_other" ? 2 : 1,
          reason: "Checkout reservation",
          notes: null,
          purpose: "checkout",
          sourceRef: { checkoutSessionId: "chk_ended" as never, lineKey: holdId },
          expiresAt: holdId === "hld_checkout_ended" ? "2026-07-07T00:00:00.000Z" : "2099-01-01T00:00:00.000Z",
        },
        withInventoryMutationAttempt(inventoryContext, randomUUID()),
      );
    }
    await drainContextProcesses({ subscriptionRunners });
    await services.holds.expireDueCheckoutHolds({ now: "2026-07-07T00:01:00.000Z", limit: 10 }, inventoryContext);

    const reserve = async (name: string, holdId: string) => {
      const reservationRequestId = `rsv_${name}`;
      await reserveOrderInventoryRequest(services, {
        orderId: `ord_${name}`,
        request: {
          reservationRequestId,
          sellerAccountId: "acc_inventory",
          inventoryItemId: item.itemId,
          quantity: 1,
          holdId,
        },
        context: inventoryContext,
      });
      const state = await services.reservations.getReservationState(reservationRequestId);
      return { status: state.status, holdId: state.holdId, rejectionReason: state.rejectionReason };
    };

    await expect(reserve("expired_hold", "hld_checkout_ended")).resolves.toEqual({
      status: "confirmed",
      holdId: "hld_order_reservation_rsv_expired_hold",
      rejectionReason: null,
    });
    await expect(reserve("first_use", "hld_checkout_used")).resolves.toEqual({
      status: "confirmed",
      holdId: "hld_checkout_used",
      rejectionReason: null,
    });
    await expect(reserve("second_use", "hld_checkout_used")).resolves.toEqual({
      status: "confirmed",
      holdId: "hld_order_reservation_rsv_second_use",
      rejectionReason: null,
    });
    // A hold for another quantity keeps its own stock beside the order's.
    await expect(reserve("other_quantity", "hld_checkout_other")).resolves.toEqual({
      status: "confirmed",
      holdId: "hld_order_reservation_rsv_other_quantity",
      rejectionReason: null,
    });
    // All six are held now, so nothing is left for an order whose hold was never placed.
    await expect(reserve("missing_hold", "hld_checkout_missing")).resolves.toEqual({
      status: "rejected",
      holdId: null,
      rejectionReason: "Holds cannot exceed the available quantity for an inventory item.",
    });
    await drainContextProcesses({ subscriptionRunners });
    await expect(services.items.getItem(item.itemId, "acc_inventory")).resolves.toMatchObject({
      held_quantity: 6,
      available_quantity: 0,
    });
  });

  it("expires abandoned checkout holds in one sweep and restores availability", async () => {
    const location = await services.storageLocations.createStorageLocation(
      {
        accountId: "acc_inventory" as never,
        name: "Checkout expiry shelf",
        shipFromCode: "CHI-EXPIRE",
        shipFromAddress,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    const item = await services.items.createItem(
      {
        accountId: "acc_inventory" as never,
        catalogItemId: catalogSeedIds.items.pikachuJungle,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: location.storageLocationId,
        totalQuantity: 1,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    const checkoutHoldId = "hld_checkout_expiry_drill" as never;
    await services.holds.createHold(
      {
        holdId: checkoutHoldId,
        accountId: "acc_inventory" as never,
        itemId: item.itemId,
        quantity: 1,
        reason: "Checkout reservation",
        notes: null,
        purpose: "checkout",
        sourceRef: {
          checkoutSessionId: "chk_expiry_drill" as never,
          lineKey: "cli_expiry_drill",
        },
        expiresAt: "2026-07-07T00:00:00.000Z",
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    await expect(services.items.getItem(item.itemId, "acc_inventory")).resolves.toMatchObject({
      held_quantity: 1,
      available_quantity: 0,
    });

    await expect(
      services.holds.expireDueCheckoutHolds(
        {
          now: "2026-07-07T00:01:00.000Z",
          limit: 10,
        },
        inventoryContext,
      ),
    ).resolves.toEqual([{ holdId: checkoutHoldId, version: 2 }]);
    await drainContextProcesses({ subscriptionRunners });

    await expect(services.holds.getHold(checkoutHoldId, "acc_inventory")).resolves.toMatchObject({
      hold_id: checkoutHoldId,
      status: "expired",
      release_reason: "checkout-expired",
      expired_at: new Date("2026-07-07T00:01:00.000Z"),
    });
    const expiredItem = await services.items.getItem(item.itemId, "acc_inventory");
    expect(expiredItem).toMatchObject({
      held_quantity: 0,
      available_quantity: 1,
    });
    expect(expiredItem?.holds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hold_id: checkoutHoldId,
          status: "expired",
        }),
      ]),
    );
    await expect(
      countStreamEventsByType(pools.inventory, `inventory.hold-${checkoutHoldId}`, "inventory.hold.expired"),
    ).resolves.toBe(1);
    await expect(
      countStreamEventsByType(pools.inventory, `inventory.hold-${checkoutHoldId}`, "inventory.hold.released"),
    ).resolves.toBe(0);
  });

  it("sweeps every seller's lapsed checkout holds and leaves one that was extended", async () => {
    const now = "2026-07-07T00:01:00.000Z";
    const sellers = ["acc_inventory", "acc_sweep_other"].map((accountId) => ({
      accountId: accountId as never,
      context: { ...inventoryContext, audit: { ...inventoryContext.audit, forAccountId: accountId as never } },
    }));
    const placeHold = async (seller: (typeof sellers)[number], holdId: string) => {
      const attempt = () => withInventoryMutationAttempt(seller.context, randomUUID());
      const location = await services.storageLocations.createStorageLocation(
        { accountId: seller.accountId, name: holdId, shipFromCode: "CHI-SWEEP", shipFromAddress },
        attempt(),
      );
      await drainContextProcesses({ subscriptionRunners });
      const item = await services.items.createItem(
        {
          accountId: seller.accountId,
          catalogItemId: catalogSeedIds.items.pikachuJungle,
          selectedOptions: [
            {
              dimensionId: catalogSeedIds.dimensions.form.dimensionId,
              optionId: catalogSeedIds.dimensions.form.optionIds.raw,
            },
            {
              dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
              optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
            },
          ],
          storageLocationId: location.storageLocationId,
          totalQuantity: 1,
        },
        attempt(),
      );
      const hold = {
        accountId: seller.accountId,
        itemId: item.itemId,
        quantity: 1,
        reason: "Checkout reservation",
        purpose: "checkout" as const,
        sourceRef: { checkoutSessionId: "chk_sweep" as never, lineKey: holdId },
      };
      await services.holds.createHold(
        { ...hold, holdId: holdId as never, expiresAt: "2026-07-07T00:00:00.000Z" },
        attempt(),
      );
      await drainContextProcesses({ subscriptionRunners });
      return { ...hold, attempt };
    };
    const own = await placeHold(sellers[0]!, "hld_sweep_own");
    const other = await placeHold(sellers[1]!, "hld_sweep_other");
    const extended = await placeHold(sellers[0]!, "hld_sweep_extended");
    // The read model has not heard of the extension yet, so it still lists the hold as lapsed.
    await services.holds.extendCheckoutHold(
      {
        accountId: "acc_inventory",
        holdId: "hld_sweep_extended",
        expiresAt: "2026-07-07T00:10:00.000Z",
        maxExtensionCount: 2,
      },
      inventoryContext,
    );

    const system: EventStoreContext = {
      tenantId: inventoryContext.tenantId,
      audit: { performedByUserId: "usr_sweep" as never, forAccountId: "acc_sweep" as never },
    };
    // One hold a page: the pass goes on until nothing is left.
    await expect(services.holds.sweepDueCheckoutHolds({ now, pageSize: 1 }, system)).resolves.toEqual({
      checked: 3,
      expired: 2,
      skipped: 1,
      problems: [],
    });
    // The read model still lists all three, but none is ended twice.
    await expect(services.holds.sweepDueCheckoutHolds({ now }, system)).resolves.toEqual({
      checked: 3,
      expired: 0,
      skipped: 3,
      problems: [],
    });
    await drainContextProcesses({ subscriptionRunners });

    const events = await pools.inventory.query<{ stream_id: string; user_id: string; account_id: string }>(
      `SELECT stream_id, performed_by_user_id AS user_id, for_account_id AS account_id
       FROM event_store_events
       WHERE event_type = 'inventory.hold.expired' AND stream_id LIKE 'inventory.hold-hld_sweep_%'
       ORDER BY stream_id`,
    );
    expect(events.rows).toEqual([
      { stream_id: "inventory.hold-hld_sweep_other", user_id: "usr_sweep", account_id: "acc_sweep_other" },
      { stream_id: "inventory.hold-hld_sweep_own", user_id: "usr_sweep", account_id: "acc_inventory" },
    ]);
    // The stock can be held again, and the extended hold still keeps its own.
    for (const hold of [own, other]) {
      const { attempt, ...params } = hold;
      await expect(
        services.holds.createHold({ ...params, purpose: "manual", sourceRef: null, expiresAt: null }, attempt()),
      ).resolves.toMatchObject({ holdId: expect.any(String) });
    }
    const { attempt, ...params } = extended;
    await expect(
      services.holds.createHold({ ...params, purpose: "manual", sourceRef: null, expiresAt: null }, attempt()),
    ).rejects.toThrow("Holds cannot exceed the available quantity for an inventory item.");
  });

  it("prevents over-holds and defaults colliding reductions to protect orders with a partial fill", async () => {
    const location = await app.request("/api/inventory/storage-locations", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Overflow",
        shipFromCode: "DFW-2",
        shipFromAddress,
      }),
    });
    const locationBody = await location.json();

    const itemResponse = await app.request("/api/inventory/items", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        catalogItemId: catalogSeedIds.items.pikachuPrismaticEvolutions,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.excellent,
          },
        ],
        storageLocationId: locationBody.id,
        totalQuantity: 5,
      }),
    });
    const itemBody = await itemResponse.json();

    const hold = await app.request(`/api/inventory/items/${itemBody.id}/holds`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        quantity: 2,
        reason: "Packing",
      }),
    });
    expect(hold.status).toBe(201);

    const overHold = await app.request(`/api/inventory/items/${itemBody.id}/holds`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        quantity: 4,
        reason: "Too much",
      }),
    });
    expect(overHold.status).toBe(400);

    const protectedAdjustment = await app.request(`/api/inventory/items/${itemBody.id}/adjustments`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        quantityDelta: -4,
        reason: "Bad cycle count",
      }),
    });
    expect(protectedAdjustment.status).toBe(200);
    await expect(protectedAdjustment.json()).resolves.toMatchObject({
      status: "hold-collision-recorded",
      collision: {
        mode: "protect-orders",
        requestedQuantity: 4,
        appliedQuantity: 3,
        refusedQuantity: 1,
      },
    });

    const protectedItem = await services.items.getItem(itemBody.id, "acc_inventory");
    expect(protectedItem).toMatchObject({
      total_quantity: 2,
      held_quantity: 2,
      available_quantity: 0,
    });
  });

  it("one movement and one audit row: boot replay and next sale preserve full, partial and refused sales", async () => {
    const createItem = async (name: string) => {
      const location = await services.storageLocations.createStorageLocation(
        {
          accountId: "acc_inventory" as never,
          name,
          shipFromCode: name.toUpperCase().replaceAll(" ", "-").slice(0, 20),
          shipFromAddress,
        },
        withInventoryMutationAttempt(inventoryContext, randomUUID()),
      );
      await drainContextProcesses({ subscriptionRunners });
      const item = await services.items.createItem(
        {
          accountId: "acc_inventory" as never,
          catalogItemId: catalogSeedIds.items.charizardBaseSet,
          selectedOptions: [
            {
              dimensionId: catalogSeedIds.dimensions.form.dimensionId,
              optionId: catalogSeedIds.dimensions.form.optionIds.raw,
            },
            {
              dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
              optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
            },
          ],
          storageLocationId: location.storageLocationId,
          totalQuantity: 3,
          acquisitionCostAmount: "75.00",
          acquisitionCostCurrencyCode: "USD",
        },
        withInventoryMutationAttempt(inventoryContext, randomUUID()),
      );
      await drainContextProcesses({ subscriptionRunners });
      return item;
    };

    const partialItem = await createItem("Partial sale shelf");
    await services.holds.createHold(
      {
        accountId: "acc_inventory" as never,
        itemId: partialItem.itemId,
        quantity: 1,
        reason: "Protected unit",
        purpose: "manual",
        sourceRef: null,
        expiresAt: null,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    const partial = await app.request(`/api/inventory/items/${partialItem.itemId}/offline-sales`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        quantity: 3,
        salePriceAmount: "125.00",
        channel: "card-show",
        idempotencyKey: "acceptance-partial-sale",
      }),
    });
    expect(partial.status).toBe(200);
    await expect(partial.json()).resolves.toMatchObject({
      itemId: partialItem.itemId,
      requestedQuantity: 3,
      appliedQuantity: 2,
      refusedQuantity: 1,
      collision: { mode: "protect-orders", appliedQuantity: 2, refusedQuantity: 1 },
    });
    const partialEvents = await pools.inventory.query<{
      event_type: string;
      stream_version: string;
      payload: Record<string, unknown>;
    }>(
      `SELECT event_type, stream_version, payload
       FROM event_store_events
       WHERE stream_id = $1
       ORDER BY stream_version`,
      [`inventory.item-${partialItem.itemId}`],
    );
    expect(partialEvents.rows.slice(-2)).toEqual([
      expect.objectContaining({
        event_type: "inventory.item.adjusted",
        payload: expect.objectContaining({ quantityDelta: -2, reasonCode: "sold-offline" }),
      }),
      expect.objectContaining({
        event_type: "inventory.item.offline-sale-recorded",
        payload: expect.objectContaining({
          quantity: 2,
          salePriceAmount: "125.00",
          acquisitionCostAmount: "75.00",
          channel: "card-show",
        }),
      }),
    ]);
    const partialLedger = await pools.inventory.query<{
      kind: string;
      quantity_delta: number | null;
      sale_price_amount: string | null;
      channel: string | null;
    }>(
      `SELECT kind, quantity_delta, sale_price_amount, channel
       FROM inventory_item_ledger
       WHERE item_id = $1 AND kind IN ('adjusted', 'offline-sale')
       ORDER BY stream_version`,
      [partialItem.itemId],
    );
    expect(partialLedger.rows).toEqual([
      { kind: "adjusted", quantity_delta: -2, sale_price_amount: null, channel: null },
      { kind: "offline-sale", quantity_delta: null, sale_price_amount: "125.00", channel: "card-show" },
    ]);
    const detailResponse = await app.request(`/api/inventory/items/${partialItem.itemId}`);
    expect(detailResponse.status).toBe(200);
    const detail = await detailResponse.json();
    expect(detail).toMatchObject({ total_quantity: 1, held_quantity: 1, available_quantity: 0 });
    expect(detail.ledger.filter((row: { kind: string }) => ["adjusted", "offline-sale"].includes(row.kind))).toEqual([
      expect.objectContaining({
        kind: "offline-sale",
        quantity_delta: null,
        sale_price_amount: "125.00",
        channel: "card-show",
        actor: "seller",
        account_id: "acc_inventory",
        ledger_entry_id: `inventory.item-${partialItem.itemId}:${partialEvents.rows.at(-1)!.stream_version}`,
        stream_version: Number(partialEvents.rows.at(-1)!.stream_version),
        occurred_at: expect.any(String),
        recorded_at: expect.any(String),
      }),
      expect.objectContaining({ kind: "adjusted", quantity_delta: -2, reason_code: "sold-offline" }),
    ]);
    const beforeReplay = await pools.inventory.query("SELECT * FROM inventory_item_ledger ORDER BY ledger_entry_id");
    const partialEventCount = partialEvents.rows.length;
    const replay = await app.request(`/api/inventory/items/${partialItem.itemId}/offline-sales`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        quantity: 3,
        salePriceAmount: "125.00",
        channel: "card-show",
        collisionMode: "protect-orders",
        idempotencyKey: "acceptance-partial-sale",
      }),
    });
    expect(replay.status).toBe(200);
    await expect(countStreamEvents(pools.inventory, `inventory.item-${partialItem.itemId}`)).resolves.toBe(
      partialEventCount,
    );
    expect((await pools.inventory.query("SELECT * FROM inventory_item_ledger ORDER BY ledger_entry_id")).rows).toEqual(
      beforeReplay.rows,
    );

    const refusedItem = await createItem("Refused sale shelf");
    await services.holds.createHold(
      {
        accountId: "acc_inventory" as never,
        itemId: refusedItem.itemId,
        quantity: 3,
        reason: "All units protected",
        purpose: "manual",
        sourceRef: null,
        expiresAt: null,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });
    const refused = await app.request(`/api/inventory/items/${refusedItem.itemId}/offline-sales`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        quantity: 3,
        channel: "in-store",
        idempotencyKey: "acceptance-refused-sale",
      }),
    });
    expect(refused.status).toBe(200);
    await expect(refused.json()).resolves.toMatchObject({
      requestedQuantity: 3,
      appliedQuantity: 0,
      refusedQuantity: 3,
    });
    await expect(
      countStreamEventsByType(
        pools.inventory,
        `inventory.item-${refusedItem.itemId}`,
        "inventory.item.offline-sale-recorded",
      ),
    ).resolves.toBe(0);
    await expect(
      countStreamEventsByType(pools.inventory, `inventory.item-${refusedItem.itemId}`, "inventory.item.adjusted"),
    ).resolves.toBe(0);
    const refusedLedger = await pools.inventory.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM inventory_item_ledger
       WHERE item_id = $1 AND kind IN ('adjusted', 'offline-sale')`,
      [refusedItem.itemId],
    );
    expect(Number(refusedLedger.rows[0]?.count ?? 0)).toBe(0);

    const fullItem = await createItem("Full sale history shelf");
    for (let index = 0; index < 51; index++) {
      await services.items.adjustItem(
        {
          accountId: "acc_inventory",
          itemId: fullItem.itemId,
          quantityDelta: 1,
          reason: "Ordinary intake",
          reasonCode: "intake",
        },
        withInventoryMutationAttempt(inventoryContext, randomUUID()),
      );
    }
    await drainContextProcesses({ subscriptionRunners });
    const full = await app.request(`/api/inventory/items/${fullItem.itemId}/offline-sales`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 2, channel: "in-store", idempotencyKey: "full-history-sale" }),
    });
    expect(full.status).toBe(200);
    await expect(full.json()).resolves.toMatchObject({ appliedQuantity: 2, refusedQuantity: 0 });
    const snapshot = await pools.inventory.query("SELECT * FROM inventory_item_ledger ORDER BY ledger_entry_id");
    expect(snapshot.rows.filter((row) => row.item_id === fullItem.itemId).length).toBeGreaterThan(50);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await drainContextProcesses({ subscriptionRunners });
    const ledgerRunner = subscriptionRunners.find(
      (runner) => runner.projectionName === "inventory-item-ledger-projection",
    )!;
    await ledgerRunner.reset();
    await drainContextProcesses({ subscriptionRunners });
    expect((await pools.inventory.query("SELECT * FROM inventory_item_ledger ORDER BY ledger_entry_id")).rows).toEqual(
      snapshot.rows,
    );
    const next = await app.request(`/api/inventory/items/${fullItem.itemId}/offline-sales`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 1, channel: "in-store", idempotencyKey: "next-history-sale" }),
    });
    expect(next.status).toBe(200);
    const history = await pools.inventory.query(`SELECT i.item_id, i.total_quantity,
      sum(l.quantity_delta)::int AS ledger_quantity, count(*)::int AS rows
      FROM inventory_items i JOIN inventory_item_ledger l ON l.item_id = i.item_id AND l.account_id = i.account_id
      GROUP BY i.item_id ORDER BY i.item_id`);
    for (const row of history.rows) expect(row.ledger_quantity).toBe(row.total_quantity);
    const window = await app.request(`/api/inventory/items/${fullItem.itemId}`);
    expect(window.status).toBe(200);
    const windowBody = await window.json();
    expect(windowBody.total_quantity).toBe(51);
    expect(windowBody.ledger).toHaveLength(50);
    expect(windowBody.ledger.filter((row: { kind: string }) => row.kind === "offline-sale")).toEqual(
      expect.arrayContaining([expect.objectContaining({ quantity_delta: null, channel: "in-store" })]),
    );
  });

  it("honors an explicit manager override by atomically releasing affected order commitments", async () => {
    const location = await services.storageLocations.createStorageLocation(
      {
        accountId: "acc_inventory" as never,
        name: "Counter collision",
        shipFromCode: "CHI-COUNTER",
        shipFromAddress,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });
    const item = await services.items.createItem(
      {
        accountId: "acc_inventory" as never,
        catalogItemId: catalogSeedIds.items.charizardBaseSet,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: location.storageLocationId,
        totalQuantity: 5,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    await reserveOrderInventoryRequest(services, {
      orderId: "ord_collision_1",
      request: {
        reservationRequestId: "rsv_collision_1",
        sellerAccountId: "acc_inventory",
        inventoryItemId: item.itemId,
        quantity: 3,
      },
      context: inventoryContext,
    });
    await drainContextProcesses({ subscriptionRunners });

    const response = await app.request(`/api/inventory/items/${item.itemId}/offline-sales`, {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        quantity: 4,
        salePriceAmount: "125.00",
        channel: "in-store",
        collisionMode: "honor-offline",
        confirmSellerCannotFulfill: true,
        idempotencyKey: "acceptance-honor-sale",
      }),
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      collision: {
        mode: "honor-offline",
        appliedQuantity: 4,
        releasedHoldQuantity: 3,
        affectedOrders: [
          {
            orderId: "ord_collision_1",
            reservationRequestId: "rsv_collision_1",
            disposition: "released",
          },
        ],
      },
    });

    await expect(services.items.getItem(item.itemId, "acc_inventory")).resolves.toMatchObject({
      total_quantity: 1,
      held_quantity: 0,
      available_quantity: 1,
    });
    await expect(services.reservations.getReservationState("rsv_collision_1")).resolves.toMatchObject({
      status: "released",
      releaseReason: "hold-collision",
    });
    const releaseEvents = await pools.inventory.query<{ payload: Record<string, unknown> }>(
      `SELECT payload
       FROM event_store_events
       WHERE stream_id = 'inventory.reservation-rsv_collision_1'
         AND event_type = 'inventory.reservation.released'`,
    );
    expect(releaseEvents.rows[0]?.payload).toMatchObject({
      orderId: "ord_collision_1",
      sellerAccountId: "acc_inventory",
      releaseReason: "hold-collision",
    });
    const collisions = await pools.inventory.query<{ mode: string; affected_orders: unknown }>(
      "SELECT mode, affected_orders FROM inventory_hold_collisions WHERE item_id = $1",
      [item.itemId],
    );
    expect(collisions.rows).toEqual([
      expect.objectContaining({
        mode: "honor-offline",
        affected_orders: [expect.objectContaining({ orderId: "ord_collision_1" })],
      }),
    ]);
    const saleLedger = await pools.inventory.query<{ kind: string; reason_code: string | null }>(
      "SELECT kind, reason_code FROM inventory_item_ledger WHERE item_id = $1 AND kind IN ('adjusted', 'offline-sale') ORDER BY stream_version",
      [item.itemId],
    );
    expect(saleLedger.rows).toEqual([
      { kind: "adjusted", reason_code: "sold-offline" },
      { kind: "offline-sale", reason_code: null },
    ]);
  });

  it("treats checkout conversion as the order commitment time when releasing the newest order", async () => {
    const location = await services.storageLocations.createStorageLocation(
      {
        accountId: "acc_inventory" as never,
        name: "Conversion collision",
        shipFromCode: "CHI-CONVERT",
        shipFromAddress,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });
    const item = await services.items.createItem(
      {
        accountId: "acc_inventory" as never,
        catalogItemId: catalogSeedIds.items.charizardBaseSet,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: location.storageLocationId,
        totalQuantity: 2,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    const checkoutHoldId = "hld_checkout_older_than_direct" as never;
    await services.holds.createHold(
      {
        holdId: checkoutHoldId,
        accountId: "acc_inventory" as never,
        itemId: item.itemId,
        quantity: 1,
        reason: "Checkout payment step",
        purpose: "checkout",
        sourceRef: { checkoutSessionId: "chk_older" as never, lineKey: "line_1" },
        expiresAt: "2099-07-17T12:00:00.000Z",
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    await reserveOrderInventoryRequest(services, {
      orderId: "ord_direct_newer_than_checkout",
      request: {
        reservationRequestId: "rsv_direct_newer_than_checkout",
        sellerAccountId: "acc_inventory",
        inventoryItemId: item.itemId,
        quantity: 1,
      },
      context: inventoryContext,
    });
    await drainContextProcesses({ subscriptionRunners });

    await reserveOrderInventoryRequest(services, {
      orderId: "ord_converted_newest",
      request: {
        reservationRequestId: "rsv_converted_newest",
        sellerAccountId: "acc_inventory",
        inventoryItemId: item.itemId,
        quantity: 1,
        holdId: checkoutHoldId,
      },
      context: inventoryContext,
    });
    await drainContextProcesses({ subscriptionRunners });

    const result = await services.holdCollisions.reduceItem(
      {
        accountId: "acc_inventory",
        itemId: item.itemId,
        requestedQuantity: 1,
        reason: "Counter sale after checkout conversion",
        mode: "honor-offline",
        actorRole: "owner",
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    expect(result.collision?.affectedOrders).toEqual([
      expect.objectContaining({
        orderId: "ord_converted_newest",
        reservationRequestId: "rsv_converted_newest",
        disposition: "released",
      }),
    ]);
    const collisionLedger = await pools.inventory.query<{ reason_code: string | null }>(
      "SELECT reason_code FROM inventory_item_ledger WHERE item_id = $1 AND kind = 'adjusted'",
      [item.itemId],
    );
    expect(collisionLedger.rows).toEqual([{ reason_code: "sold-offline" }]);
    await expect(services.reservations.getReservationState("rsv_converted_newest")).resolves.toMatchObject({
      status: "released",
    });
    await expect(services.reservations.getReservationState("rsv_direct_newer_than_checkout")).resolves.toMatchObject({
      status: "confirmed",
    });
  });

  it("serializes a simultaneous reservation and stock reduction so one unit is never double-committed", async () => {
    const location = await services.storageLocations.createStorageLocation(
      {
        accountId: "acc_inventory" as never,
        name: "Race shelf",
        shipFromCode: "CHI-RACE",
        shipFromAddress,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });
    const item = await services.items.createItem(
      {
        accountId: "acc_inventory" as never,
        catalogItemId: catalogSeedIds.items.charizardBaseSet,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: location.storageLocationId,
        totalQuantity: 1,
      },
      withInventoryMutationAttempt(inventoryContext, randomUUID()),
    );
    await drainContextProcesses({ subscriptionRunners });

    const reservationInput = {
      orderId: "ord_collision_race",
      request: {
        reservationRequestId: "rsv_collision_race",
        sellerAccountId: "acc_inventory",
        inventoryItemId: item.itemId,
        quantity: 1,
      },
      context: inventoryContext,
    } as const;
    const [reservationAttempt] = await Promise.allSettled([
      reserveOrderInventoryRequest(services, reservationInput),
      services.holdCollisions.reduceItem(
        {
          accountId: "acc_inventory",
          itemId: item.itemId,
          requestedQuantity: 1,
          reason: "Concurrent counter sale",
        },
        withInventoryMutationAttempt(inventoryContext, randomUUID()),
      ),
    ]);
    if (reservationAttempt.status === "rejected") {
      await reserveOrderInventoryRequest(services, reservationInput);
    }
    await drainContextProcesses({ subscriptionRunners });

    const stock = await services.items.getItem(item.itemId, "acc_inventory");
    expect(stock).not.toBeNull();
    expect(stock!.total_quantity).toBeGreaterThanOrEqual(stock!.held_quantity);
    expect(stock!.available_quantity).toBe(stock!.total_quantity - stock!.held_quantity);
    expect([
      [0, 0],
      [1, 1],
    ]).toContainEqual([stock!.total_quantity, stock!.held_quantity]);
  });

  it("enforces inventory write permissions", async () => {
    const unauthorizedApp = new Hono<InventoryApiEnv>();
    unauthorizedApp.onError((error, c) => {
      if (error instanceof InventoryDomainError) {
        return c.json({ error: error.message }, 400);
      }

      console.error(error);
      return c.json(
        {
          error: {
            code: "internal_error",
            message: "Internal server error.",
          },
        },
        500,
      );
    });
    unauthorizedApp.use("/api/inventory/*", async (c, next) => {
      c.set("actor", {
        accountId: "acc_inventory",
        permissions: ["inventory.view"],
      });
      c.set("context", inventoryContext);
      await next();
    });
    unauthorizedApp.use("/api/inventory/*", async (c, next) => {
      await next();

      if (c.req.method !== "GET" && c.req.method !== "HEAD") {
        await drainContextProcesses({
          subscriptionRunners,
        });
      }
    });
    unauthorizedApp.route("/api/inventory", buildInventoryApi(services));

    const writeResponse = await unauthorizedApp.request("/api/inventory/storage-locations", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({
        name: "Blocked",
        shipFromCode: "MSP-1",
        shipFromAddress,
      }),
    });
    expect(writeResponse.status).toBe(403);
    const offlineSaleResponse = await unauthorizedApp.request("/api/inventory/items/inv_1/offline-sales", {
      method: "POST",
      headers: { "Inventory-Mutation-Attempt": randomUUID(), "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 1, channel: "in-store", idempotencyKey: "forbidden-sale" }),
    });
    expect(offlineSaleResponse.status).toBe(403);
  });

  it("does not let a released claim owner complete a reclaimed idempotency row", async () => {
    await claimInventoryAdjustmentIdempotency(pools.inventory, {
      idempotencyKey: "stale-completion",
      accountId: "acc_inventory",
      itemId: "inv_a",
      commandFingerprint: "fingerprint-a",
      claimGeneration: "generation-a",
    });
    await releaseInventoryAdjustmentIdempotency(pools.inventory, {
      idempotencyKey: "stale-completion",
      commandFingerprint: "fingerprint-a",
      claimGeneration: "generation-a",
    });
    await claimInventoryAdjustmentIdempotency(pools.inventory, {
      idempotencyKey: "stale-completion",
      accountId: "acc_inventory",
      itemId: "inv_b",
      commandFingerprint: "fingerprint-a",
      claimGeneration: "generation-b",
    });

    await expect(
      completeInventoryAdjustmentIdempotency(pools.inventory, {
        idempotencyKey: "stale-completion",
        commandFingerprint: "fingerprint-a",
        claimGeneration: "generation-a",
        resultItemId: "inv_a",
        resultVersion: 2,
        resultCollision: null,
      }),
    ).resolves.toBe(false);
    const row = await pools.inventory.query<{
      status: string;
      command_fingerprint: string;
      claim_generation: string;
      result_version: string | null;
      result_collision: unknown;
    }>(
      `SELECT status, command_fingerprint, claim_generation, result_version, result_collision
       FROM inventory_item_adjustment_idempotency
       WHERE idempotency_key = 'stale-completion'`,
    );
    expect(row.rows).toEqual([
      {
        status: "in_progress",
        command_fingerprint: "fingerprint-a",
        claim_generation: "generation-b",
        result_version: null,
        result_collision: null,
      },
    ]);
  });

  it("hides cross-account inventory items", async () => {
    const otherContext: EventStoreContext = {
      tenantId: "tnt_test" as never,
      audit: {
        performedByUserId: "usr_other" as never,
        forAccountId: "acc_other" as never,
      },
    };

    const location = await services.storageLocations.createStorageLocation(
      {
        accountId: "acc_other" as never,
        name: "Other location",
        shipFromCode: "NYC-1",
        shipFromAddress,
      },
      withInventoryMutationAttempt(otherContext, randomUUID()),
    );
    await drainContextProcesses({
      subscriptionRunners,
    });

    await services.items.createItem(
      {
        accountId: "acc_other" as never,
        catalogItemId: catalogSeedIds.items.charizardBaseSet,
        selectedOptions: [
          {
            dimensionId: catalogSeedIds.dimensions.form.dimensionId,
            optionId: catalogSeedIds.dimensions.form.optionIds.raw,
          },
          {
            dimensionId: catalogSeedIds.dimensions.condition.dimensionId,
            optionId: catalogSeedIds.dimensions.condition.optionIds.nearMint,
          },
        ],
        storageLocationId: location.storageLocationId,
        totalQuantity: 2,
      },
      withInventoryMutationAttempt(otherContext, randomUUID()),
    );
    await drainContextProcesses({
      subscriptionRunners,
    });

    const listResponse = await app.request("/api/inventory/items");
    const listBody = await listResponse.json();
    expect(listBody.items).toHaveLength(0);
  });

  it("creates deterministic cross-context seed data and stays idempotent", async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(catalogModule, pools.catalog);
    await bootstrapContextDatabase(orderingSourceModule, pools.ordering);
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await catalogModule.seed?.(pools.catalog);
    await syncContextProjectionGroups(runtime, "inventory", { requiredOnly: true });
    await inventoryModule.seed?.(pools.inventory);
    await drainContextProcesses({
      subscriptionRunners,
    });

    const seededServices = createInventoryServices(pools.inventory);
    const items = await seededServices.items.listItems({
      accountId: demoIdentitySeedIds.accountId,
      limit: 50,
      offset: 0,
    });
    const demoAccountInventoryItemIds = [
      inventorySeedIds.items.charizardBaseSetNearMint,
      inventorySeedIds.items.charizardBaseSetPsa8,
      inventorySeedIds.items.pikachuJungleLightlyPlayed,
      inventorySeedIds.items.lugiaNeoGenesisNearMint,
      inventorySeedIds.items.lugiaNeoGenesisBgs95,
      inventorySeedIds.items.mewtwoBlackStarPromoNearMint,
      inventorySeedIds.items.pikachuPrismaticEvolutionsNearMint,
      inventorySeedIds.items.pikachuPrismaticEvolutionsPsa10,
      inventorySeedIds.items.prismaticEvolutionsBoosterPack,
      inventorySeedIds.items.surgingSparksBoosterBox,
      inventorySeedIds.items.twilightMasqueradeEliteTrainerBox,
    ];
    const demoAccountCatalogItemIds = [
      catalogSeedIds.items.charizardBaseSet,
      catalogSeedIds.items.pikachuJungle,
      catalogSeedIds.items.lugiaNeoGenesis,
      catalogSeedIds.items.mewtwoBlackStarPromo,
      catalogSeedIds.items.pikachuPrismaticEvolutions,
      catalogSeedIds.items.prismaticEvolutionsBoosterPack,
      catalogSeedIds.items.surgingSparksBoosterBox,
      catalogSeedIds.items.twilightMasqueradeEliteTrainerBox,
    ];

    expect(items.total).toBe(demoAccountInventoryItemIds.length);
    expect(new Set(items.items.map((item) => item.item_id))).toEqual(new Set(demoAccountInventoryItemIds));
    expect(new Set(items.items.map((item) => item.account_id))).toEqual(new Set([demoIdentitySeedIds.accountId]));
    expect(new Set(items.items.map((item) => item.catalog_catalog_item_id))).toEqual(
      new Set(demoAccountCatalogItemIds),
    );

    const charizardItem = await seededServices.items.getItem(
      inventorySeedIds.items.charizardBaseSetNearMint,
      demoIdentitySeedIds.accountId,
    );
    expect(charizardItem).toMatchObject({
      item_id: inventorySeedIds.items.charizardBaseSetNearMint,
      catalog_catalog_item_id: catalogSeedIds.items.charizardBaseSet,
      item_title: "Charizard",
      item_subtitle: "Base Set 4/102 Holo Rare",
      held_quantity: 1,
      available_quantity: 2,
    });
    expect(charizardItem?.holds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hold_id: inventorySeedIds.holds.charizardCheckout,
          status: "active",
        }),
      ]),
    );
    expect(
      charizardItem?.ledger
        .filter((entry) => entry.kind === "adjusted")
        .map((entry) => ({ reason: entry.reason, reason_code: entry.reason_code })),
    ).toEqual(
      expect.arrayContaining([
        { reason: "Cycle count increase", reason_code: "correction" },
        { reason: "Reserve correction", reason_code: "correction" },
      ]),
    );

    const gradedCharizardItem = await seededServices.items.getItem(
      inventorySeedIds.items.charizardBaseSetPsa8,
      demoIdentitySeedIds.accountId,
    );
    expect(gradedCharizardItem).toMatchObject({
      item_id: inventorySeedIds.items.charizardBaseSetPsa8,
      catalog_catalog_item_id: catalogSeedIds.items.charizardBaseSet,
      product_summary: "Form: Graded | Grading Company: PSA | Grade: NM-MT 8",
      graded_card: {
        gradingCompany: "PSA",
        grade: "NM-MT 8",
        certificationNumber: "81234567",
        population: {
          populationAtGrade: 1842,
          populationHigher: 721,
          source: "PSA population report",
          asOf: "2026-04-01",
        },
      },
      available_quantity: 1,
    });

    const pikachuItem = await seededServices.items.getItem(
      inventorySeedIds.items.pikachuJungleLightlyPlayed,
      demoIdentitySeedIds.accountId,
    );
    expect(pikachuItem).toMatchObject({
      item_id: inventorySeedIds.items.pikachuJungleLightlyPlayed,
      catalog_catalog_item_id: catalogSeedIds.items.pikachuJungle,
      item_title: "Pikachu",
      item_subtitle: "Jungle 60/64 Common",
      held_quantity: 0,
      available_quantity: 8,
    });
    expect(pikachuItem?.holds).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          hold_id: inventorySeedIds.holds.pikachuPackingReleased,
          status: "released",
        }),
      ]),
    );

    const eventCountBefore = await countEvents(pools.inventory, "inventory.");
    await pools.inventory.query(
      `UPDATE event_store_events
       SET payload = payload - 'reasonCode'
       WHERE stream_id = $1
         AND event_type = 'inventory.item.adjusted'`,
      [`inventory.item-${inventorySeedIds.items.charizardBaseSetNearMint}`],
    );
    await bootstrapContextDatabase(inventoryModule, pools.inventory);
    await inventoryModule.seed?.(pools.inventory);
    const eventCountAfter = await countEvents(pools.inventory, "inventory.");
    expect(eventCountAfter).toBe(eventCountBefore);
    const legacyAdjustedPayloads = await pools.inventory.query<{ payload: Record<string, unknown> }>(
      `SELECT payload
       FROM event_store_events
       WHERE stream_id = $1
         AND event_type = 'inventory.item.adjusted'
       ORDER BY stream_version`,
      [`inventory.item-${inventorySeedIds.items.charizardBaseSetNearMint}`],
    );
    expect(legacyAdjustedPayloads.rows).toHaveLength(2);
    expect(legacyAdjustedPayloads.rows.every((row) => !("reasonCode" in row.payload))).toBe(true);

    const storageLocations = await seededServices.storageLocations.listStorageLocations({
      accountId: demoIdentitySeedIds.accountId,
      includeArchived: true,
    });
    expect(storageLocations.map((location) => location.storage_location_id).sort()).toEqual(
      [
        inventorySeedIds.storageLocations.northShelf,
        inventorySeedIds.storageLocations.vaultAnnex,
        inventorySeedIds.storageLocations.archivedOverflow,
      ].sort(),
    );
  }, 60000);
});
