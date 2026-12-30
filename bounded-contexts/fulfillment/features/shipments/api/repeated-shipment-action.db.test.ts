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
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { module as fulfillmentModule } from "../../../index";
import type { FulfillmentShipmentCommand } from "../domain/domain";
import { FulfillmentMutationConflictError } from "../domain/mutation-attempt";
import { createFulfillmentShipmentRuntime } from "./runtime";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

const at = "2026-08-02T12:00:00.000Z";
const address = { name: "A", line1: "1 Main", city: "Austin", state: "TX", postalCode: "78701", country: "US" };
const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_test" as never, forAccountId: "acc_seller" as never },
};
const attempt = {
  shipmentId: "shp_repeat",
  sellerAccountId: "acc_seller",
  mutationAttemptId: "218f47d2-9d2a-4d68-8f33-6fb718c7829c",
};

describeDb("A cancel or dispatch whose answer was lost", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["fulfillment"], "fulfillment_repeat");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pool = createMultiContextTestPools(urls).fulfillment;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ fulfillment: pool });
    await bootstrapContextDatabase(fulfillmentModule, pool);
  });
  afterAll(async () => closeMultiContextTestPools({ fulfillment: pool }));

  /** A shipment being packed, with its page, taken further by `commands`. */
  async function shipment(...commands: FulfillmentShipmentCommand[]) {
    const eventStore = createPostgresEventStore({ pool });
    const services = createFulfillmentShipmentRuntime({
      eventStore,
      checkpointStore: { loadCheckpoint: async () => ZERO_GLOBAL_POSITION, saveCheckpoint: async () => undefined },
      db: pool,
    });
    const streamId = "fulfillment.shipment-shp_repeat";
    for (const command of [
      {
        type: "CreateShipment",
        shipmentId: "shp_repeat" as never,
        orderId: "ord_repeat" as never,
        buyerAccountId: "acc_buyer" as never,
        sellerAccountId: "acc_seller" as never,
        shippingOption: "standard",
        shippingDestinationSnapshot: address,
        shippingOriginSnapshot: address,
        lines: [
          {
            lineId: "spl_repeat" as never,
            orderLineId: "oli_repeat",
            catalogItemId: "cat_repeat",
            productId: "cat_repeat::",
            itemTitle: "Card",
            itemSubtitle: null,
            productSummary: null,
            quantity: 1,
          },
        ],
        createdAt: at,
      },
      { type: "StartShipmentPacking", startedAt: at },
      ...commands,
    ] satisfies FulfillmentShipmentCommand[]) {
      await services.commandHandler({ streamId, command, context });
    }
    await pool.query(
      `INSERT INTO fulfillment_shipment_pages (
         shipment_id, tenant_id, order_id, buyer_account_id, seller_account_id, shipping_option,
         status, package_status, created_at, updated_at
       ) VALUES ('shp_repeat','tnt_test','ord_repeat','acc_buyer','acc_seller','standard','packing','packing',$1,$1)`,
      [at],
    );
    return { services, types: async () => (await eventStore.readStream({ streamId })).map((event) => event.eventType) };
  }

  it("cancels once when the same request arrives twice together and again later", async () => {
    const { services, types } = await shipment({
      type: "CancelShipment",
      cancelledAt: at,
      cancellationSignal: { orderId: "ord_repeat" as never, reason: "buyer-cancelled", origin: "order-cancelled" },
    });
    const [first, second] = await Promise.all([
      services.cancelShipment(attempt, context),
      services.cancelShipment(attempt, context),
    ]);
    expect(second).toEqual(first);
    await expect(services.cancelShipment(attempt, context)).resolves.toEqual(first);
    expect((await types()).filter((type) => type === "fulfillment.shipment.cancelled")).toHaveLength(1);
    await expect(services.dispatchShipment(attempt, context)).rejects.toThrow(FulfillmentMutationConflictError);
  });

  it("repeats a dispatch's answer during a payment review, and starts no other dispatch", async () => {
    const { services, types } = await shipment(
      { type: "ConfirmShipmentPackingLine", lineId: "spl_repeat" as never, confirmedAt: at },
      { type: "PrepareShipmentPackage", packageCount: 1, preparedAt: at },
      {
        type: "AttachShipmentLabel",
        shippingMethod: "standard",
        carrierName: "USPS",
        labelReference: "lbl",
        trackingIdentifier: "trk",
        postageAmountCents: 499,
        postageCurrency: "USD",
        attachedAt: at,
      },
    );
    const review = (status: "opened" | "closed") =>
      pool.query(
        `INSERT INTO fulfillment_payment_fraud_review_holds (
           provider_review_id, payment_id, order_ids, buyer_account_id, status, opened_at, updated_at, last_stream_version
         ) VALUES ('prv_1','pay_1','["ord_repeat"]','acc_buyer',$1,$2,$2,1)
         ON CONFLICT (provider_review_id) DO UPDATE SET status = EXCLUDED.status`,
        [status, at],
      );
    const held = "Shipment dispatch is blocked while Stripe reviews the payment.";
    const before = await types();
    await review("opened");
    await expect(services.dispatchShipment(attempt, context)).rejects.toThrow(held);
    expect(await types()).toEqual(before);

    await review("closed");
    const first = await services.dispatchShipment(attempt, context);
    await review("opened");
    await expect(services.dispatchShipment(attempt, context)).resolves.toEqual(first);
    await expect(
      services.dispatchShipment({ ...attempt, mutationAttemptId: "318f47d2-9d2a-4d68-8f33-6fb718c7829c" }, context),
    ).rejects.toThrow(held);
    expect((await types()).filter((type) => type === "fulfillment.shipment.dispatched")).toHaveLength(1);
  });
});
