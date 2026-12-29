import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import type { PostageLabelProvider } from "@chase-sets/postage-labels";
import { module as fulfillmentModule } from "../../../index";
import type { FulfillmentShipmentCommand } from "../domain/domain";
import { buildFulfillmentShipmentProjectionHandlers } from "../read-model/projection";
import { createFulfillmentShipmentMcpHandlers } from "./mcp";
import { createFulfillmentShipmentRuntime, type FulfillmentShipmentServices } from "./runtime";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const at = "2026-08-02T12:00:00.000Z";
const shipmentId = "shp_00000000000000000000000001";
const streamId = `fulfillment.shipment-${shipmentId}`;
const lineId = "spl_00000000000000000000000001" as never;
const address = { name: "A", line1: "1 Main", city: "Austin", state: "TX", postalCode: "78701", country: "US" };
const actor = {
  sessionId: "ses_1",
  tenantId: "tnt_test",
  userId: "usr_test",
  accountId: "acc_seller",
  membershipId: "mbr_1",
  roleKey: "owner",
  permissions: ["fulfillment.view", "fulfillment.manage"],
};
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
};
const key = (digit: number) => `${digit}18f47d2-9d2a-4d68-8f33-6fb718c7829c`;
const parcel = { lengthInches: 6, widthInches: 4, heightInches: 1, weightOunces: 4 };
const label = {
  providerName: "fake-postage",
  providerMode: "test" as const,
  providerShipmentId: "fake_shipment",
  providerLabelId: "fake_label",
  providerRateId: "fake_rate",
  carrierName: "USPS",
  serviceLevel: "GroundAdvantage",
  labelReference: "fake_label",
  labelDocumentUrl: "https://labels.invalid/fake.pdf",
  trackingIdentifier: "fake_tracking",
  postageAmountCents: 499,
  postageCurrency: "USD",
  purchasedAt: at,
};
const reused = /key was already used|conflicts with its immutable receipt/;

describeDb("An agent that asks for a shipment step again", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["fulfillment"], "fulfillment_agent_step");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);
    await pool.query(
      `INSERT INTO fulfillment_shipment_tenant_resolutions
         (shipment_id, tenant_id, seller_account_id, status, reason_code, resolved_at)
       VALUES ($1,'tnt_test','acc_seller','resolved','authoritative-history',now()) ON CONFLICT DO NOTHING`,
      [shipmentId],
    );
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  /** A shipment waiting to be packed, its page, the agent tools and a postage provider that sells nothing real. */
  async function harness() {
    const eventStore = createPostgresEventStore({ pool });
    const provider = {
      providerName: "fake-postage",
      providerMode: "test" as const,
      purchaseUspsLabel: vi.fn(async () => label),
      voidLabel: vi.fn(async () => ({
        providerName: "fake-postage",
        providerMode: "test" as const,
        refundReference: "fake_refund",
        refundStatus: "submitted",
        voidedAt: at,
      })),
    };
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
      db: pool,
      postageLabelProvider: provider as unknown as PostageLabelProvider,
    });
    const handlers = buildFulfillmentShipmentProjectionHandlers(pool);
    let projected = 0;
    /** What the projection does some time after a write. */
    const page = async () => {
      for (const event of await eventStore.readStream({ streamId, fromVersion: projected + 1 })) {
        await handlers[event.eventType]?.(toTransportEvent(event));
        projected = event.streamVersion;
      }
    };
    const run = async (...commands: readonly FulfillmentShipmentCommand[]) => {
      for (const command of commands) await services.commandHandler({ streamId, command, context });
      await page();
    };
    const tool =
      (name: string, from: FulfillmentShipmentServices = services) =>
      (idempotencyKey: string, more: Record<string, unknown> = {}) =>
        createFulfillmentShipmentMcpHandlers(from).toolHandlers[`fulfillment.${name}`]!({
          actor,
          tool: null as never,
          arguments: {
            accountId: "acc_seller",
            shipmentId,
            reason: "next",
            serviceLevel: "GroundAdvantage",
            package: parcel,
            idempotencyKey,
            ...more,
          },
          request: new Request("https://api.test/mcp"),
          protocol: { protocolVersion: "2025-06-18", stateless: false, clientInfo: null, clientCapabilities: null },
        }) as Promise<Record<string, unknown>>;
    const types = async () => (await eventStore.readStream({ streamId })).map((event) => event.eventType);
    const operations = async () =>
      (await pool.query("SELECT operation_kind, status FROM fulfillment_postage_label_operations ORDER BY created_at"))
        .rows;
    await run({
      type: "CreateShipment",
      shipmentId: shipmentId as never,
      orderId: "ord_00000000000000000000000001" as never,
      buyerAccountId: "acc_buyer" as never,
      sellerAccountId: "acc_seller" as never,
      shippingOption: "standard",
      shippingDestinationSnapshot: address,
      shippingOriginSnapshot: address,
      lines: [
        {
          lineId,
          orderLineId: "oli_1",
          catalogItemId: "cat_1",
          productId: "cat_1::",
          itemTitle: "Card",
          itemSubtitle: null,
          productSummary: null,
          quantity: 1,
        },
      ],
      createdAt: at,
    });
    const packing = () =>
      run(
        { type: "StartShipmentPacking", startedAt: at },
        { type: "ConfirmShipmentPackingLine", lineId, confirmedAt: at },
      );
    const packed = async () => {
      await packing();
      await run({ type: "PrepareShipmentPackage", packageCount: 1, preparedAt: at });
    };
    return {
      services,
      provider,
      page,
      run,
      tool,
      advance: tool("advance-shipment"),
      types,
      operations,
      packing,
      packed,
    };
  }

  it("gets the packing it asked for again, and no label", async () => {
    const { advance, page, packing, provider, types, operations } = await harness();
    await packing();
    const first = await advance(key(1));
    expect(first).toMatchObject({ action: "complete-packing", status: "awaiting-label" });
    await page();
    const events = await types();
    expect(await advance(key(1))).toEqual(first);
    expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
    expect(await operations()).toEqual([]);
    expect(await types()).toEqual(events);
  });

  it("moves on only with a new key, one step at a time", async () => {
    const { advance, page, run, provider } = await harness();
    const steps: unknown[] = [];
    for (const [digit, action] of [
      [1, "start-packing"],
      [2, "complete-packing"],
      [3, "buy-label"],
      [4, "dispatch"],
    ] as const) {
      if (action === "complete-packing") await run({ type: "ConfirmShipmentPackingLine", lineId, confirmedAt: at });
      const first = await advance(key(digit));
      await page();
      expect(await advance(key(digit))).toEqual(first);
      steps.push(first.action);
    }
    expect(steps).toEqual(["start-packing", "complete-packing", "buy-label", "dispatch"]);
    expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
    expect(await advance(key(1))).toMatchObject({ action: "start-packing" });
    expect(await advance(key(3))).toMatchObject({ action: "buy-label", trackingIdentifier: label.trackingIdentifier });
  });

  it("never turns a step that was lost before it was made into a label", async () => {
    const { services, tool, advance, packing, run, provider, operations } = await harness();
    await packing();
    const lost = tool("advance-shipment", {
      ...services,
      packShipment: async () => {
        throw new Error("lost");
      },
    });
    await expect(lost(key(1))).rejects.toThrow("lost");
    await run({ type: "PrepareShipmentPackage", packageCount: 1, preparedAt: at });
    await expect(advance(key(1))).rejects.toThrow("This shipment can't be marked packed because it's already packed.");
    expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
    expect(await operations()).toEqual([]);
  });

  it("gets its label again after that label was voided, and buys no other", async () => {
    const { advance, tool, page, packed, provider } = await harness();
    await packed();
    const first = await advance(key(1));
    await page();
    const voided = await tool("void-label")(key(2));
    await page();
    expect(await tool("void-label")(key(2))).toEqual(voided);
    expect(provider.voidLabel).toHaveBeenCalledOnce();
    expect(await advance(key(1))).toMatchObject({
      action: "buy-label",
      status: first.status,
      trackingIdentifier: label.trackingIdentifier,
    });
    expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
  });

  it("makes one step of two calls sent together", async () => {
    const { advance, page, packing, provider, types } = await harness();
    await packing();
    const [first, second] = await Promise.all([advance(key(1)), advance(key(1))]);
    expect(second).toEqual(first);
    await page();
    // Each may be told that the other is still at it. Asked once more, both have their label.
    await Promise.allSettled([advance(key(2)), advance(key(2))]);
    await page();
    expect(await advance(key(2))).toMatchObject({ action: "buy-label", trackingIdentifier: label.trackingIdentifier });
    expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
    expect(await types()).not.toContain("fulfillment.shipment.dispatched");
  });

  it("is refused when the key was used for another request", async () => {
    const { advance, tool, page, packing, provider, types } = await harness();
    await packing();
    await advance(key(1));
    await page();
    const events = await types();
    await expect(advance(key(1), { packageCount: 2 })).rejects.toThrow(reused);
    await expect(advance(key(1), { package: { ...parcel, weightOunces: 5 } })).rejects.toThrow(reused);
    await expect(advance(key(1), { shipmentId: "shp_00000000000000000000000002" })).rejects.toThrow();
    await expect(tool("purchase-label")(key(1))).rejects.toThrow(reused);
    await expect(tool("raise-shipment-exception")(key(1), { exceptionType: "other" })).rejects.toThrow(reused);
    expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
    expect(await types()).toEqual(events);
  });

  it("keeps a key to the step it was given, though that step was never made", async () => {
    const { services, tool, advance, packing, provider, operations, page, types } = await harness();
    await packing();
    const lost = tool("advance-shipment", {
      ...services,
      packShipment: async () => {
        throw new Error("lost");
      },
    });
    await expect(lost(key(1))).rejects.toThrow("lost");
    const events = await types();
    for (const [name, more] of [
      ["raise-shipment-exception", { exceptionType: "other" }],
      ["cancel-shipment", {}],
      ["dispatch-shipment", {}],
      ["purchase-label", {}],
      ["void-label", {}],
    ] as const)
      await expect(tool(name)(key(1), more), name).rejects.toThrow("This idempotency key was already used");
    expect(await types()).toEqual(events);
    expect(await operations()).toEqual([]);
    expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
    expect(await advance(key(1))).toMatchObject({ action: "complete-packing" });
    await page();
    // A label the key was given to buy may be bought by name too, once.
    const unsold = tool("advance-shipment", {
      ...services,
      purchaseUspsLabel: async () => {
        throw new Error("lost");
      },
    });
    await expect(unsold(key(2))).rejects.toThrow("lost");
    const bought = await tool("purchase-label")(key(2));
    await page();
    expect(await advance(key(2))).toMatchObject({ trackingIdentifier: bought.trackingIdentifier });
    expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
  });
  it("buys nothing on any path with a key that another step used", async () => {
    const { services, packing, page, provider } = await harness();
    await packing();
    const attempt = { shipmentId, sellerAccountId: "acc_seller", mutationAttemptId: key(1) };
    await services.packShipment({ ...attempt, packageCount: 1 }, context);
    await page();
    await expect(
      services.purchaseUspsLabel({ ...attempt, serviceLevel: "GroundAdvantage", package: parcel }, context),
    ).rejects.toThrow(reused);
    expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
  });

  it("gets the result of a step an older server made with its key", async () => {
    const { services, advance, packing, page, provider } = await harness();
    await packing();
    const attempt = { shipmentId, sellerAccountId: "acc_seller" };
    const packed = await services.packShipment({ ...attempt, packageCount: 1, mutationAttemptId: key(1) }, context);
    await page();
    expect(await advance(key(1))).toMatchObject({ action: "complete-packing", version: packed.version });
    expect(provider.purchaseUspsLabel).not.toHaveBeenCalled();
    await services.purchaseUspsLabel(
      { ...attempt, mutationAttemptId: key(2), serviceLevel: "GroundAdvantage", package: parcel },
      context,
    );
    await page();
    expect(await advance(key(2))).toMatchObject({ action: "buy-label", trackingIdentifier: label.trackingIdentifier });
    expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
  });

  it("gets the first answer of a purchase, a dispatch, a report or a cancel after the page shows it", async () => {
    const { tool, page, packed, provider } = await harness();
    await packed();
    for (const [digit, name, more] of [
      [1, "purchase-label", {}],
      [2, "dispatch-shipment", {}],
      [3, "raise-shipment-exception", { exceptionType: "carrier-delay" }],
    ] as const) {
      const first = await tool(name)(key(digit), more);
      await page();
      expect(await tool(name)(key(digit), more)).toEqual(first);
    }
    expect(provider.purchaseUspsLabel).toHaveBeenCalledOnce();
    await expect(tool("dispatch-shipment")(key(4))).rejects.toThrow("This shipment can't be marked shipped");
  });

  it("gets the first answer of a cancel after the page shows it", async () => {
    const { tool, page, packing, run, types } = await harness();
    await packing();
    await run({
      type: "CancelShipment",
      cancelledAt: at,
      cancellationSignal: {
        orderId: "ord_00000000000000000000000001" as never,
        reason: "buyer-cancelled",
        origin: "order-cancelled",
      },
    });
    const first = await tool("cancel-shipment")(key(1));
    await page();
    expect(await tool("cancel-shipment")(key(1))).toEqual(first);
    expect((await types()).filter((type) => type === "fulfillment.shipment.cancelled")).toHaveLength(1);
  });
});
