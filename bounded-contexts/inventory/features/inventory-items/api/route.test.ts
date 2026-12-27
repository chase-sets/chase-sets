import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { InventoryApiEnv } from "../../../api";
import type { InventoryHoldServices } from "../../holds/api/runtime";
import { InventoryOfflineSaleUnconfirmedError } from "../../hold-collisions/api/offline-sale-outcome";
import type { InventoryHoldCollisionServices } from "../../hold-collisions/api/runtime";
import { inventoryItemRoutes } from "./route";
import type { InventoryItemServices } from "./runtime";

const context: EventStoreContext = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_test" as never,
    forAccountId: "acc_inventory" as never,
  },
};

const listingStockResult = {
  inventoryItemId: "itm_1",
  storageLocationId: "sloc_1",
  createdStorageLocation: false,
  createdInventoryItem: false,
  adjustedQuantityBy: 0,
  snapshot: {
    inventoryItemId: "itm_1",
    catalogItemId: "cat_1",
    productId: "cat_1::form:graded",
    selectedOptions: [{ dimensionId: "form", optionId: "graded" }],
    gradedCard: null,
    storageLocationId: "sloc_1",
    storageLocationName: "Listing stock",
    shipFromCode: "LISTING-STOCK",
    shipFromAddress: {
      name: "Inventory",
      line1: "100 Test Lane",
      line2: null,
      city: "Chicago",
      state: "IL",
      postalCode: "60601",
      country: "US",
      phone: null,
      email: null,
    },
    totalQuantity: 1,
    availableQuantity: 1,
    acquisitionCostAmount: null,
    acquisitionCostCurrencyCode: null,
  },
} satisfies Awaited<ReturnType<InventoryItemServices["ensureListingStock"]>>;

function buildApp(
  items: InventoryItemServices,
  options: Readonly<{ roleKey?: string; holdCollisions?: InventoryHoldCollisionServices }> = {},
) {
  const app = new Hono<InventoryApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      accountId: "acc_inventory",
      roleKey: options.roleKey,
      permissions: ["inventory.view", "inventory.manage"],
    });
    c.set("context", context);
    await next();
  });
  app.route(
    "/items",
    inventoryItemRoutes(
      items,
      createHoldServices(),
      options.holdCollisions ?? {
        reduceItem: vi.fn(async (params) => ({
          itemId: params.itemId,
          version: 3,
          requestedQuantity: params.requestedQuantity,
          appliedQuantity: params.requestedQuantity,
          refusedQuantity: 0,
          collision: null,
        })),
        projectors: [],
      },
    ),
  );
  return app;
}

function createItemServices(overrides: Partial<InventoryItemServices> = {}): InventoryItemServices {
  return {
    listItems: async () => ({ items: [], total: 0 }),
    getItem: async () => null,
    createItem: async () => ({ itemId: "itm_1" as never, version: 1 }),
    adjustItem: async () => ({ itemId: "itm_1" as never, version: 2 }),
    ensureListingStock: vi.fn<InventoryItemServices["ensureListingStock"]>(async () => listingStockResult),
    commandHandler: async () => {
      throw new Error("command handler not expected");
    },
    projectors: [],
    ...overrides,
  } as unknown as InventoryItemServices;
}

function createHoldServices(): InventoryHoldServices {
  return {
    createHold: async () => ({ holdId: "hold_1", version: 1 }),
    releaseHold: async () => ({ holdId: "hold_1", version: 2 }),
    commandHandler: async () => {
      throw new Error("command handler not expected");
    },
    projectors: [],
  } as unknown as InventoryHoldServices;
}

describe("inventory item routes", () => {
  it("passes a trimmed search to the account's items and nothing at all without one", async () => {
    const listItems = vi.fn<InventoryItemServices["listItems"]>(async () => ({ items: [], total: 3 }));
    const app = buildApp(createItemServices({ listItems }));

    const response = await app.request("/items?limit=25&offset=50&search=%20base%20set%20");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [], total: 3, count: 0, limit: 25, offset: 50 });
    expect(listItems).toHaveBeenLastCalledWith({
      accountId: "acc_inventory",
      limit: 25,
      offset: 50,
      search: "base set",
    });

    for (const path of ["/items", "/items?search=", "/items?search=%20%20"]) {
      await app.request(path);
      expect(listItems).toHaveBeenLastCalledWith({ accountId: "acc_inventory", limit: 50, offset: 0 });
    }
  });

  it("allows seller-selected market estimates and cost-only corrections, never costs on reductions", async () => {
    const adjustItem = vi.fn<InventoryItemServices["adjustItem"]>(async () => ({ itemId: "itm_1", version: 2 }));
    const app = buildApp(createItemServices({ adjustItem }));
    const post = (input: object) =>
      app.request("/items/itm_1/adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
    const receiptCost = { kind: "market-rate-v2", marketUnitAmount: "1.00" };
    expect((await post({ quantityDelta: 2, reason: "Delivery", receiptCost })).status).toBe(200);
    expect(adjustItem.mock.calls[0]?.[0]).toMatchObject({
      accountId: "acc_inventory",
      receiptCost: { ...receiptCost, rateBps: 7500, deductionCents: 30 },
    });
    const correction = {
      quantityDelta: 0,
      reasonCode: "correction",
      reason: "Invoice arrived",
      correctsEntryId: "entry",
      receiptCost: { kind: "actual", totalAmount: "1.03", currencyCode: "USD" },
    };
    adjustItem.mockResolvedValueOnce({ itemId: "itm_1", version: 2, receiptEntryId: "replacement" });
    expect(await (await post(correction)).json()).toMatchObject({
      status: "receipt-cost-corrected",
      receiptEntryId: "replacement",
    });
    expect(adjustItem.mock.calls[1]?.[0]).toMatchObject(correction);
    expect((await post({ ...correction, quantityDelta: 1 })).status).toBe(400);
    expect((await post({ quantityDelta: -1, receiptCost })).status).toBe(400);
    expect(adjustItem).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["string", { certificationNumber: "cert-123" }, { certificationNumber: "cert-123" }],
    ["null", { certificationNumber: null }, { certificationNumber: null }],
    ["absent", {}, {}],
  ])(
    "forwards POST items certificationNumber when %s with the authenticated account",
    async (_name, sent, forwarded) => {
      const createItem = vi.fn<InventoryItemServices["createItem"]>(async () => ({
        itemId: "itm_graded" as never,
        version: 1,
      }));
      const app = buildApp(createItemServices({ createItem }));
      const selectedOptions = [{ dimensionId: "form", optionId: "graded" }];
      const response = await app.request("/items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          accountId: "acc_attacker",
          catalogItemId: "cat_1",
          selectedOptions,
          ...sent,
          storageLocationId: "loc_1",
          totalQuantity: 1,
        }),
      });
      expect(response.status).toBe(201);
      expect(await response.json()).toEqual({ id: "itm_graded", version: 1, status: "created" });
      expect(createItem).toHaveBeenCalledExactlyOnceWith(
        {
          accountId: "acc_inventory",
          catalogItemId: "cat_1",
          selectedOptions,
          ...forwarded,
          storageLocationId: "loc_1",
          totalQuantity: 1,
          acquisitionCostAmount: null,
          acquisitionCostCurrencyCode: null,
          acquisitionOccurrence: { kind: "unknown" },
        },
        context,
      );
      expect(Object.hasOwn(createItem.mock.calls[0]![0], "certificationNumber")).toBe("certificationNumber" in sent);
      expect(createItem.mock.calls[0]![0]).not.toHaveProperty("gradedCard");
    },
  );
  it("maps seller acquisition time on create and positive adjustment without accepting a source", async () => {
    const createItem = vi.fn<InventoryItemServices["createItem"]>(async () => ({
      itemId: "itm_1" as never,
      version: 1,
    }));
    const adjustItem = vi.fn<InventoryItemServices["adjustItem"]>(async () => ({ itemId: "itm_1", version: 2 }));
    const app = buildApp(createItemServices({ createItem, adjustItem }));
    const acquiredAt = "2026-09-01T05:00:00-05:00";

    expect(
      (
        await app.request("/items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            catalogItemId: "cat_1",
            selectedOptions: [],
            storageLocationId: "loc_1",
            totalQuantity: 1,
            acquisitionOccurredAt: acquiredAt,
            acquisitionSource: "forged",
          }),
        })
      ).status,
    ).toBe(201);
    expect(createItem).toHaveBeenCalledWith(
      expect.objectContaining({
        acquisitionOccurrence: { kind: "occurred", occurredAt: acquiredAt, source: "seller-supplied" },
      }),
      context,
    );

    expect(
      (
        await app.request("/items/itm_1/adjustments", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ quantityDelta: 1, reason: "Intake", acquisitionOccurredAt: acquiredAt }),
        })
      ).status,
    ).toBe(200);
    expect(adjustItem).toHaveBeenCalledWith(
      expect.objectContaining({
        acquisitionOccurrence: { kind: "occurred", occurredAt: acquiredAt, source: "seller-supplied" },
      }),
      context,
    );
  });

  it("rejects acquisition time on a stock reduction before collision handling", async () => {
    const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>();
    const app = buildApp(createItemServices(), { holdCollisions: { reduceItem, projectors: [] } });
    const response = await app.request("/items/itm_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quantityDelta: -1,
        reason: "Reduction",
        acquisitionOccurredAt: "2026-09-01T00:00:00Z",
      }),
    });
    expect(response.status).toBe(400);
    expect(reduceItem).not.toHaveBeenCalled();
  });

  it("passes a valid graded card shape into listing stock creation", async () => {
    const ensureListingStock = vi.fn<InventoryItemServices["ensureListingStock"]>(async () => listingStockResult);
    const app = buildApp(createItemServices({ ensureListingStock }));

    const response = await app.fetch(
      new Request("http://inventory.test/items/listing-stock/ensure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          catalogItemId: "cat_1",
          selectedOptions: [{ dimensionId: "form", optionId: "graded" }],
          gradedCard: {
            gradingCompany: "PSA",
            grade: "10",
            certificationNumber: "12345678",
            population: null,
            conditionDescriptors: ["Gem Mint"],
          },
          quantity: 1,
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(ensureListingStock).toHaveBeenCalledWith(
      expect.objectContaining({
        gradedCard: expect.objectContaining({
          gradingCompany: "PSA",
          grade: "10",
          conditionDescriptors: ["Gem Mint"],
        }),
      }),
      context,
    );
  });

  it("rejects malformed graded card shapes before listing stock creation", async () => {
    const ensureListingStock = vi.fn<InventoryItemServices["ensureListingStock"]>(async () => listingStockResult);
    const app = buildApp(createItemServices({ ensureListingStock }));

    const response = await app.fetch(
      new Request("http://inventory.test/items/listing-stock/ensure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          catalogItemId: "cat_1",
          selectedOptions: [{ dimensionId: "form", optionId: "graded" }],
          gradedCard: {
            gradingCompany: "PSA",
            certificationNumber: "12345678",
            population: null,
            conditionDescriptors: [],
          },
          quantity: 1,
        }),
      }),
    );

    expect(response.status).toBe(400);
    expect(ensureListingStock).not.toHaveBeenCalled();
  });

  it("preserves non-object graded card inputs as null for listing stock creation", async () => {
    const ensureListingStock = vi.fn<InventoryItemServices["ensureListingStock"]>(async () => listingStockResult);
    const app = buildApp(createItemServices({ ensureListingStock }));

    const response = await app.fetch(
      new Request("http://inventory.test/items/listing-stock/ensure", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          catalogItemId: "cat_1",
          gradedCard: "not-a-card",
          quantity: 1,
        }),
      }),
    );

    expect(response.status).toBe(201);
    expect(ensureListingStock).toHaveBeenCalledWith(expect.objectContaining({ gradedCard: null }), context);
  });

  it("defaults negative adjustments to protect orders and returns the partial collision outcome", async () => {
    const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>(async () => ({
      itemId: "inv_1",
      version: 3,
      requestedQuantity: 4,
      appliedQuantity: 2,
      refusedQuantity: 2,
      collision: {
        mode: "protect-orders",
        authorizedByRole: null,
        requestedQuantity: 4,
        appliedQuantity: 2,
        refusedQuantity: 2,
        heldQuantity: 3,
        availableQuantity: 2,
        releasedHoldQuantity: 0,
        affectedOrders: [
          {
            holdId: "hld_1",
            orderId: "ord_1",
            reservationRequestId: "rsv_1",
            quantity: 3,
            disposition: "protected",
          },
        ],
      },
    }));
    const app = buildApp(createItemServices(), {
      holdCollisions: { reduceItem, projectors: [] },
    });

    const response = await app.request("/items/inv_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantityDelta: -4, reason: "Counter count" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      status: "hold-collision-recorded",
      message: "2 are set aside for orders, so they weren't removed. Orders that need this stock: ord_1.",
      collision: {
        mode: "protect-orders",
        appliedQuantity: 2,
        refusedQuantity: 2,
        affectedOrders: [{ orderId: "ord_1", disposition: "protected" }],
      },
    });
    expect(reduceItem).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "protect-orders", actorRole: null }),
      context,
    );
  });

  it("forwards optional adjustment reason fields and preserves legacy omission", async () => {
    const adjustItem = vi.fn<InventoryItemServices["adjustItem"]>(async (params) => ({
      itemId: params.itemId,
      version: 2,
    }));
    const app = buildApp(createItemServices({ adjustItem }));

    const extended = await app.request("/items/inv_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quantityDelta: 1,
        reason: "Found during shelf count",
        reasonCode: "found",
        note: "  Behind the display case  ",
      }),
    });
    const legacy = await app.request("/items/inv_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantityDelta: 1, reason: "Legacy count" }),
    });

    expect(extended.status).toBe(200);
    expect(legacy.status).toBe(200);
    expect(adjustItem).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ reasonCode: "found", note: "Behind the display case" }),
      context,
    );
    expect(adjustItem.mock.calls[1]?.[0]).not.toHaveProperty("reasonCode");
    expect(adjustItem.mock.calls[1]?.[0]).not.toHaveProperty("note");
  });

  it("rejects unknown reason codes and derives sold-offline for honor offline", async () => {
    const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>(async (params) => ({
      itemId: params.itemId,
      version: 3,
      requestedQuantity: params.requestedQuantity,
      appliedQuantity: params.requestedQuantity,
      refusedQuantity: 0,
      collision: null,
    }));
    const app = buildApp(createItemServices(), {
      roleKey: "manager",
      holdCollisions: { reduceItem, projectors: [] },
    });

    const unknown = await app.request("/items/inv_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantityDelta: 1, reason: "Count", reasonCode: "other" }),
    });
    const producerOnly = await app.request("/items/inv_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quantityDelta: -1,
        reason: "Forged channel sale",
        reasonCode: "sold-external-channel",
      }),
    });
    const conflicting = await app.request("/items/inv_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quantityDelta: -1,
        reason: "Counter sale",
        reasonCode: "damaged",
        collisionMode: "honor-offline",
        confirmSellerCannotFulfill: true,
      }),
    });
    const derived = await app.request("/items/inv_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quantityDelta: -1,
        reason: "Counter sale",
        collisionMode: "honor-offline",
        confirmSellerCannotFulfill: true,
      }),
    });

    expect(unknown.status).toBe(400);
    expect(producerOnly.status).toBe(400);
    expect(conflicting.status).toBe(400);
    expect(derived.status).toBe(200);
    expect(reduceItem).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: "sold-offline" }), context);
  });

  it("requires manager-or-owner authority and explicit confirmation for honor offline", async () => {
    const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>();
    const collisions = { reduceItem, projectors: [] } satisfies InventoryHoldCollisionServices;
    const fulfillmentApp = buildApp(createItemServices(), { roleKey: "fulfillment", holdCollisions: collisions });
    const forbidden = await fulfillmentApp.request("/items/inv_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantityDelta: -1, reason: "Counter sale", collisionMode: "honor-offline" }),
    });
    expect(forbidden.status).toBe(403);

    const managerApp = buildApp(createItemServices(), { roleKey: "manager", holdCollisions: collisions });
    const unconfirmed = await managerApp.request("/items/inv_1/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantityDelta: -1, reason: "Counter sale", collisionMode: "honor-offline" }),
    });
    expect(unconfirmed.status).toBe(400);
    await expect(unconfirmed.json()).resolves.toMatchObject({
      error: { code: "honor_offline_confirmation_required" },
    });
    expect(reduceItem).not.toHaveBeenCalled();
  });

  it("records a typed offline sale through the existing reduction service", async () => {
    const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>(async (params) => ({
      itemId: params.itemId,
      version: 4,
      requestedQuantity: params.requestedQuantity,
      appliedQuantity: 2,
      refusedQuantity: 1,
      collision: {
        mode: "protect-orders",
        authorizedByRole: null,
        requestedQuantity: 3,
        appliedQuantity: 2,
        refusedQuantity: 1,
        heldQuantity: 1,
        availableQuantity: 2,
        releasedHoldQuantity: 0,
        affectedOrders: [],
      },
    }));
    const app = buildApp(createItemServices(), { holdCollisions: { reduceItem, projectors: [] } });

    const response = await app.request("/items/inv_1/offline-sales", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quantity: 3,
        salePriceAmount: "125.00",
        channel: "card-show",
        note: "  Saturday table  ",
        idempotencyKey: " sale-1 ",
      }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      itemId: "inv_1",
      version: 4,
      requestedQuantity: 3,
      appliedQuantity: 2,
      refusedQuantity: 1,
      collision: expect.objectContaining({ mode: "protect-orders", appliedQuantity: 2, refusedQuantity: 1 }),
    });
    expect(reduceItem).toHaveBeenCalledWith(
      {
        accountId: "acc_inventory",
        itemId: "inv_1",
        requestedQuantity: 3,
        reason: "Offline sale",
        reasonCode: "sold-offline",
        note: "Saturday table",
        mode: "protect-orders",
        actorRole: null,
        offlineSale: {
          idempotencyKey: "sale-1",
          salePriceAmount: "125.00",
          channel: "card-show",
        },
      },
      context,
    );
  });

  it.each([
    ["unknown", "We couldn't confirm this sale", "If it isn't there, open the item again and enter the sale."],
    [
      "other-details",
      "You already sent this form with different details",
      "If it isn't there, or this is another sale",
    ],
    ["stock-changing", "The item's stock was still changing", "If you keep seeing this, contact support."],
  ] as const)(
    "answers an offline sale that may be recorded with a retryable 503 (%s)",
    async (reason, says, advises) => {
      const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>(async () => {
        throw new InventoryOfflineSaleUnconfirmedError("Synthetic internal cause", { reason });
      });
      const app = buildApp(createItemServices(), { holdCollisions: { reduceItem, projectors: [] } });
      try {
        const response = await app.request("/items/inv_1/offline-sales", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ quantity: 1, channel: "card-show", idempotencyKey: "sale-1" }),
        });
        expect(response.status).toBe(503);
        const body = await response.json();
        expect(body).toEqual({ error: { code: "offline_sale_unconfirmed", message: expect.stringContaining(says) } });
        expect(body.error.message).toContain(advises);
        // Whatever the reason, a sale is only entered anew once an earlier copy can no longer record it.
        expect(body.error.message).toMatch(/wait 10 minutes after your last try/iu);
        expect(JSON.stringify(body)).not.toContain("Synthetic internal cause");
        expect(logged).toHaveBeenCalledOnce();
      } finally {
        logged.mockRestore();
      }
    },
  );

  it.each(["125", "abc", "-1.00", "1e5", "", "99999999999.00"])(
    "rejects malformed canonical money %j before offline-sale reduction",
    async (salePriceAmount) => {
      const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>();
      const app = buildApp(createItemServices(), { holdCollisions: { reduceItem, projectors: [] } });

      const response = await app.request("/items/inv_1/offline-sales", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          quantity: 1,
          salePriceAmount,
          channel: "in-store",
          idempotencyKey: "sale-1",
        }),
      });

      expect(response.status).toBe(400);
      expect(reduceItem).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["null", { salePriceAmount: null }],
    ["absent", {}],
  ])("preserves %s offline-sale price behavior", async (_name, priceFields) => {
    const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>(async (params) => ({
      itemId: params.itemId,
      version: 2,
      requestedQuantity: params.requestedQuantity,
      appliedQuantity: params.requestedQuantity,
      refusedQuantity: 0,
      collision: null,
    }));
    const app = buildApp(createItemServices(), { holdCollisions: { reduceItem, projectors: [] } });

    const response = await app.request("/items/inv_1/offline-sales", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        quantity: 1,
        ...priceFields,
        channel: "in-store",
        idempotencyKey: "sale-1",
      }),
    });

    expect(response.status).toBe(200);
    expect(reduceItem).toHaveBeenCalledWith(
      expect.objectContaining({ offlineSale: expect.objectContaining({ salePriceAmount: null }) }),
      context,
    );
  });

  it.each([
    ["zero quantity", { quantity: 0, channel: "in-store", idempotencyKey: "sale-1" }],
    ["fractional quantity", { quantity: 1.5, channel: "in-store", idempotencyKey: "sale-1" }],
    ["unknown channel", { quantity: 1, channel: "other-marketplace", idempotencyKey: "sale-1" }],
    ["blank key", { quantity: 1, channel: "other", idempotencyKey: " " }],
    ["key over 200 characters", { quantity: 1, channel: "other", idempotencyKey: "k".repeat(201) }],
    ["key that cannot be stored", { quantity: 1, channel: "other", idempotencyKey: "sale\u0000-1" }],
    ["caller sold time", { quantity: 1, channel: "other", idempotencyKey: "sale-1", soldAt: "2026-01-01" }],
    ["caller recorded time", { quantity: 1, channel: "other", idempotencyKey: "sale-1", recordedAt: "2026-01-01" }],
    ["currency", { quantity: 1, channel: "other", idempotencyKey: "sale-1", currencyCode: "USD" }],
  ])("rejects %s in an offline sale request", async (_name, body) => {
    const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>();
    const app = buildApp(createItemServices(), { holdCollisions: { reduceItem, projectors: [] } });

    const response = await app.request("/items/inv_1/offline-sales", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    expect(response.status).toBe(400);
    expect(reduceItem).not.toHaveBeenCalled();
  });

  it("records an offline sale whose key is exactly at the limit", async () => {
    const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>(async (params) => ({
      itemId: params.itemId,
      version: 2,
      requestedQuantity: params.requestedQuantity,
      appliedQuantity: params.requestedQuantity,
      refusedQuantity: 0,
      collision: null,
    }));
    const app = buildApp(createItemServices(), { holdCollisions: { reduceItem, projectors: [] } });
    const idempotencyKey = "k".repeat(200);

    const response = await app.request("/items/inv_1/offline-sales", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ quantity: 1, channel: "in-store", idempotencyKey }),
    });

    expect(response.status).toBe(200);
    expect(reduceItem).toHaveBeenCalledWith(
      expect.objectContaining({ offlineSale: expect.objectContaining({ idempotencyKey }) }),
      context,
    );
  });

  it("retains role and explicit confirmation checks for honor-offline sales", async () => {
    const reduceItem = vi.fn<InventoryHoldCollisionServices["reduceItem"]>();
    const fulfillmentApp = buildApp(createItemServices(), {
      roleKey: "fulfillment",
      holdCollisions: { reduceItem, projectors: [] },
    });
    const body = {
      quantity: 1,
      channel: "in-store",
      collisionMode: "honor-offline",
      idempotencyKey: "sale-1",
    };
    expect(
      (
        await fulfillmentApp.request("/items/inv_1/offline-sales", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(403);

    const managerApp = buildApp(createItemServices(), {
      roleKey: "manager",
      holdCollisions: { reduceItem, projectors: [] },
    });
    expect(
      (
        await managerApp.request("/items/inv_1/offline-sales", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(400);
    expect(reduceItem).not.toHaveBeenCalled();
  });
});
