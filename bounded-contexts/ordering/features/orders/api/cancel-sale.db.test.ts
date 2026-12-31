import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { toTransportEvent, type TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { module as orderingModule } from "../../../index";
import { buildOrderingFulfillmentCancellationProjectionHandlers } from "../integrations/fulfillment/fulfillment-projection";
import { buildOrderingMoneyTimelineProjectionHandlers } from "../integrations/money-timeline/money-timeline-projection";
import { buildOrderingPaymentDisputeProjectionHandlers } from "../integrations/payment-disputes/payment-dispute-projection";
import { buildOrderingOrderProjectionHandlers } from "../read-model/projection";
import { claimSellerOrderCapacity } from "./order-capacity";
import {
  context,
  createCheckpointStore,
  createOrderingOrderRuntimeForTest,
  shipFromAddress,
  shippingAddress,
  taxSnapshot,
} from "./runtime-test-harness";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["ordering"] as const;
const occurredAt = "2026-08-22T12:00:00.000Z";

type OrderStatusFixture = "pending-reservation" | "pending-payment" | "ready-for-fulfillment";

function fulfillmentEvent(type: string, data: Record<string, unknown>): TransportEvent {
  return buildTransportEvent(type, data, {
    id: `evt_${type.replaceAll(".", "_")}`,
    streamId: `fulfillment.shipment-${String(data.shipmentId)}`,
    tenantId: "tnt_test",
    audit: context.audit,
    timing: { occurredAt, recordedAt: occurredAt },
  });
}

describeDb("seller self-service cancellation db", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;
  let eventStore: EventStore;
  let services: ReturnType<typeof createOrderingOrderRuntimeForTest>;
  let orderProjection: ReturnType<typeof buildOrderingOrderProjectionHandlers>;
  let fulfillmentProjection: ReturnType<typeof buildOrderingFulfillmentCancellationProjectionHandlers>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "ordering_cancel_sale");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.ordering.query(orderingModule.schemaSql);
    eventStore = createPostgresEventStore({ pool: pools.ordering });
    services = runtime(eventStore);
    orderProjection = buildOrderingOrderProjectionHandlers(pools.ordering);
    fulfillmentProjection = buildOrderingFulfillmentCancellationProjectionHandlers(pools.ordering);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function runtime(store: EventStore) {
    return createOrderingOrderRuntimeForTest({
      eventStore: store,
      checkpointStore: createCheckpointStore(),
      db: pools.ordering,
      shippingQuotePolicy: {
        quote: () => ({
          shippingOption: "standard",
          baseAmount: "4.99",
          discountAmount: "0.00",
          chargeAmount: "4.99",
        }),
      },
    });
  }

  async function projectStoredEvents(events: readonly Parameters<typeof toTransportEvent>[0][]) {
    for (const storedEvent of events) {
      const event = toTransportEvent(storedEvent);
      await orderProjection[event.type]?.(event);
    }
  }

  async function createOrder(
    orderId: string,
    status: OrderStatusFixture,
    accounts: Readonly<{ buyer?: string; seller?: string }> = {},
  ) {
    const buyerAccountId = accounts.buyer ?? "acc_buyer";
    const sellerAccountId = accounts.seller ?? "acc_seller";
    const sourceReferenceId = `chk_${orderId}`;
    const listingId = `lst_${orderId}`;
    const inventoryItemId = `inv_${orderId}`;
    const reservationRequestId = `rsv_${orderId}`;
    const streamId = `ordering.order-${orderId}`;
    const storedEvents = [];

    const created = await services.commandHandler({
      streamId,
      command: {
        type: "CreateOrder",
        orderId: orderId as never,
        sourceType: "cart-checkout",
        sourceReferenceId,
        buyerAccountId: buyerAccountId as never,
        sellerAccountId: sellerAccountId as never,
        shippingOption: "standard",
        itemSubtotalAmount: "20.00",
        shippingBaseAmount: "4.99",
        shippingDiscountAmount: "0.00",
        shippingChargeAmount: "4.99",
        shippingPlanSnapshot: {} as never,
        salesTaxAmount: "0.00",
        taxSnapshot,
        totalAmount: "24.99",
        shippingDestinationSnapshot: shippingAddress,
        shippingOriginSnapshot: shipFromAddress,
        commercialTermsSnapshot: {
          marketplaceSalesFeeAmount: "1.00",
          sellerNetAmount: "19.00",
          termsScheduleId: "cts_default",
          termsAgreementId: null,
          termsResolvedAt: occurredAt,
        },
        lines: [
          {
            lineId: `oli_${orderId}` as never,
            listingId,
            inventoryItemId,
            catalogItemId: "cat_1",
            productId: "cat_1::" as never,
            itemTitle: "Charizard",
            itemSubtitle: null,
            selectedOptions: [],
            productSummary: null,
            gradedCard: null,
            unitPriceAmount: "20.00",
            quantity: 1,
            lineTotalAmount: "20.00",
            marketplaceSalesFeeUnitAmount: "1.00",
            marketplaceSalesFeeTotalAmount: "1.00",
            sellerNetUnitAmount: "19.00",
            sellerNetTotalAmount: "19.00",
          },
        ],
        reservationRequests: [
          {
            reservationRequestId,
            inventoryItemId,
            sellerAccountId,
            quantity: 1,
          },
        ],
      },
      context,
    });
    storedEvents.push(...created.storedEvents);

    if (status !== "pending-reservation") {
      const confirmed = await services.commandHandler({
        streamId,
        command: {
          type: "RecordReservationConfirmed",
          reservationRequestId,
          holdId: `hld_${orderId}`,
          confirmedAt: occurredAt,
        },
        context,
      });
      storedEvents.push(...confirmed.storedEvents);
    }

    if (status === "ready-for-fulfillment") {
      const ready = await services.commandHandler({
        streamId,
        command: { type: "MarkReadyForFulfillment", readyForFulfillmentAt: occurredAt },
        context,
      });
      storedEvents.push(...ready.storedEvents);
    }

    await projectStoredEvents(storedEvents);
    return { buyerAccountId, sellerAccountId, sourceReferenceId, listingId, streamId };
  }

  async function applyShipmentCreated(orderId: string) {
    const shipmentId = `shp_${orderId}`;
    await fulfillmentProjection["fulfillment.shipment.created"]?.(
      fulfillmentEvent("fulfillment.shipment.created", { shipmentId, orderId, createdAt: occurredAt }),
    );
    return shipmentId;
  }

  async function applyShipmentState(
    orderId: string,
    eventType:
      | "fulfillment.shipment.packing-started"
      | "fulfillment.shipment.package-prepared"
      | "fulfillment.shipment.label-attached"
      | "fulfillment.shipment.dispatched"
      | "fulfillment.shipment.cancelled",
  ) {
    const shipmentId = await applyShipmentCreated(orderId);
    const dataByType = {
      "fulfillment.shipment.packing-started": { shipmentId, startedAt: occurredAt },
      "fulfillment.shipment.package-prepared": { shipmentId, preparedAt: occurredAt },
      "fulfillment.shipment.label-attached": { shipmentId, attachedAt: occurredAt },
      "fulfillment.shipment.dispatched": { shipmentId, dispatchedAt: occurredAt },
      "fulfillment.shipment.cancelled": { shipmentId, cancelledAt: occurredAt },
    } as const;
    await fulfillmentProjection[eventType]?.(fulfillmentEvent(eventType, dataByType[eventType]));
  }

  async function cancellationEvents(streamId: string) {
    return (await eventStore.readStream({ streamId })).filter(
      (event) => event.eventType === "ordering.order.cancelled",
    );
  }

  /** The buyer is refused for the same reason as the seller, and both pages are told it. */
  async function expectRefusedForBoth(
    order: Awaited<ReturnType<typeof createOrder>>,
    orderId: string,
    reason: string,
    message: string,
  ) {
    await expect(services.cancelPurchase({ orderId, buyerAccountId: order.buyerAccountId }, context)).rejects.toThrow(
      `Purchase cancellation ${message}`,
    );
    const told = { self_service_cancellation_available: false, cancellation_unavailable_reason: reason };
    expect(await services.getPurchase(orderId, order.buyerAccountId)).toMatchObject(told);
    expect(await services.getSale(orderId, order.sellerAccountId)).toMatchObject(told);
    expect(await cancellationEvents(order.streamId)).toHaveLength(0);
  }

  async function seedReleaseClaims(order: Awaited<ReturnType<typeof createOrder>>) {
    await pools.ordering.query(
      `INSERT INTO ordering_listing_purchase_limit_claims (
         claim_id, source_type, source_reference_id, buyer_account_id, listing_id,
         quantity, status, claimed_at, released_at
       ) VALUES ($1, 'cart-checkout', $2, $3, $4, 1, 'claimed', $5, NULL)`,
      [`opl_${order.streamId}`, order.sourceReferenceId, order.buyerAccountId, order.listingId, occurredAt],
    );
    await pools.ordering.query(
      `INSERT INTO ordering_listing_purchase_limit_usage (
         buyer_account_id, listing_id, marketplace_day, day_quantity,
         customer_account_quantity, updated_at
       ) VALUES ($1, $2, $3::date, 1, 1, $4)`,
      [order.buyerAccountId, order.listingId, occurredAt.slice(0, 10), occurredAt],
    );
    await claimSellerOrderCapacity(pools.ordering, [
      { sellerAccountId: order.sellerAccountId, orderIds: [order.streamId.replace("ordering.order-", "")] },
    ]);
  }

  async function releaseSnapshot(orderId: string, buyerAccountId: string, listingId: string) {
    const [purchaseLimit, usage, capacity] = await Promise.all([
      pools.ordering.query<{ status: string }>(
        `SELECT status FROM ordering_listing_purchase_limit_claims
         WHERE buyer_account_id = $1 AND listing_id = $2`,
        [buyerAccountId, listingId],
      ),
      pools.ordering.query<{ day_quantity: number | string; customer_account_quantity: number | string }>(
        `SELECT day_quantity, customer_account_quantity
         FROM ordering_listing_purchase_limit_usage
         WHERE buyer_account_id = $1 AND listing_id = $2`,
        [buyerAccountId, listingId],
      ),
      pools.ordering.query<{ status: string }>(
        `SELECT status FROM ordering_seller_open_order_claims WHERE order_id = $1`,
        [orderId],
      ),
    ]);
    return {
      purchaseLimit: purchaseLimit.rows[0]?.status,
      dayQuantity: Number(usage.rows[0]?.day_quantity),
      accountQuantity: Number(usage.rows[0]?.customer_account_quantity),
      capacity: capacity.rows[0]?.status,
    };
  }

  it("cancels a ready-for-fulfillment sale while its shipment is awaiting-package", async () => {
    const order = await createOrder("ord_ready", "ready-for-fulfillment");
    await applyShipmentCreated("ord_ready");

    await services.cancelSale({ orderId: "ord_ready", sellerAccountId: order.sellerAccountId }, context);

    const events = await cancellationEvents(order.streamId);
    expect(events).toHaveLength(1);
    expect(events[0]?.payload).toMatchObject({
      orderId: "ord_ready",
      reason: "seller-cancelled",
      statusBeforeCancellation: "ready-for-fulfillment",
    });
  });

  it("fails closed with the fulfillment-started direction after packing begins", async () => {
    const order = await createOrder("ord_packing", "ready-for-fulfillment");
    await applyShipmentState("ord_packing", "fulfillment.shipment.packing-started");

    await expect(
      services.cancelSale({ orderId: "ord_packing", sellerAccountId: order.sellerAccountId }, context),
    ).rejects.toThrow("Sale cancellation is now handled through support because fulfillment has started.");
    expect(await cancellationEvents(order.streamId)).toHaveLength(0);
  });

  it("fails closed and asks to try again when Fulfillment has not reported the shipment yet", async () => {
    const order = await createOrder("ord_absent", "ready-for-fulfillment");

    await expect(
      services.cancelSale({ orderId: "ord_absent", sellerAccountId: order.sellerAccountId }, context),
    ).rejects.toThrow(
      "Sale cancellation is not ready yet because its shipment is still being set up. Try again in a few minutes, and contact support if this does not change.",
    );
    await expectRefusedForBoth(
      order,
      "ord_absent",
      "fulfillment-pending",
      "is not ready yet because its shipment is still being set up. Try again in a few minutes, and contact support if this does not change.",
    );
  });

  it.each([
    ["packing", "fulfillment.shipment.packing-started", "fulfillment-started", "fulfillment has started"],
    ["awaiting-label", "fulfillment.shipment.package-prepared", "fulfillment-started", "fulfillment has started"],
    ["label-attached", "fulfillment.shipment.label-attached", "fulfillment-started", "fulfillment has started"],
    ["dispatched", "fulfillment.shipment.dispatched", "fulfillment-started", "fulfillment has started"],
    ["cancelled", "fulfillment.shipment.cancelled", "shipment-cancelled", "its shipment was cancelled"],
  ] as const)("rejects the production-projected %s shipment state", async (_shipmentStatus, eventType, reason, why) => {
    const order = await createOrder(`ord_${_shipmentStatus}`, "ready-for-fulfillment");
    await applyShipmentState(`ord_${_shipmentStatus}`, eventType);

    await expect(
      services.cancelSale({ orderId: `ord_${_shipmentStatus}`, sellerAccountId: order.sellerAccountId }, context),
    ).rejects.toThrow(`Sale cancellation is now handled through support because ${why}.`);
    await expectRefusedForBoth(
      order,
      `ord_${_shipmentStatus}`,
      reason,
      `is now handled through support because ${why}.`,
    );
  });

  it("rejects a caller who is not the sale's owning account", async () => {
    const order = await createOrder("ord_owner", "ready-for-fulfillment");
    await applyShipmentCreated("ord_owner");

    await expect(
      services.cancelSale({ orderId: "ord_owner", sellerAccountId: "acc_not_owner" }, context),
    ).rejects.toThrow("Sale not found.");
    expect(await cancellationEvents(order.streamId)).toHaveLength(0);
  });

  it.each(["pending-payment", "pending-reservation"] as const)(
    "continues to cancel a %s sale without a fulfillment row",
    async (status) => {
      const order = await createOrder(`ord_${status}`, status);

      await services.cancelSale({ orderId: `ord_${status}`, sellerAccountId: order.sellerAccountId }, context);

      const events = await cancellationEvents(order.streamId);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({
        reason: "seller-cancelled",
        statusBeforeCancellation: status,
      });
    },
  );

  it("cancels once for two simultaneous seller cancels and keeps retries and releases idempotent", async () => {
    const order = await createOrder("ord_race", "ready-for-fulfillment");
    await applyShipmentCreated("ord_race");
    await seedReleaseClaims(order);

    // The second cancel waits for the first one's limit release, then finds the order already cancelled.
    await Promise.all([
      services.cancelSale({ orderId: "ord_race", sellerAccountId: order.sellerAccountId }, context),
      services.cancelSale({ orderId: "ord_race", sellerAccountId: order.sellerAccountId }, context),
    ]);
    expect(await cancellationEvents(order.streamId)).toHaveLength(1);

    await services.cancelSale({ orderId: "ord_race", sellerAccountId: order.sellerAccountId }, context);
    const cancellation = (await cancellationEvents(order.streamId))[0]!;
    expect(await cancellationEvents(order.streamId)).toHaveLength(1);

    const beforeProjection = await releaseSnapshot("ord_race", order.buyerAccountId, order.listingId);
    expect(beforeProjection).toEqual({
      purchaseLimit: "released",
      dayQuantity: 0,
      accountQuantity: 0,
      capacity: "claimed",
    });

    await orderProjection["ordering.order.cancelled"]?.(toTransportEvent(cancellation));
    const afterProjection = await releaseSnapshot("ord_race", order.buyerAccountId, order.listingId);
    expect(afterProjection).toEqual({
      purchaseLimit: "released",
      dayQuantity: 0,
      accountQuantity: 0,
      capacity: "released",
    });
  });

  it("leaves identical purchase-limit and seller-capacity release rows for buyer and seller cancellation", async () => {
    const buyerOrder = await createOrder("ord_buyer", "ready-for-fulfillment", {
      buyer: "acc_buyer_a",
      seller: "acc_seller_a",
    });
    const sellerOrder = await createOrder("ord_seller", "ready-for-fulfillment", {
      buyer: "acc_buyer_b",
      seller: "acc_seller_b",
    });
    await applyShipmentCreated("ord_buyer");
    await applyShipmentCreated("ord_seller");
    await seedReleaseClaims(buyerOrder);
    await seedReleaseClaims(sellerOrder);

    await services.cancelPurchase({ orderId: "ord_buyer", buyerAccountId: buyerOrder.buyerAccountId }, context);
    await services.cancelSale({ orderId: "ord_seller", sellerAccountId: sellerOrder.sellerAccountId }, context);
    const buyerCancellation = (await cancellationEvents(buyerOrder.streamId))[0]!;
    const sellerCancellation = (await cancellationEvents(sellerOrder.streamId))[0]!;
    await orderProjection["ordering.order.cancelled"]?.(toTransportEvent(buyerCancellation));
    await orderProjection["ordering.order.cancelled"]?.(toTransportEvent(sellerCancellation));

    const buyerRelease = await releaseSnapshot("ord_buyer", buyerOrder.buyerAccountId, buyerOrder.listingId);
    const sellerRelease = await releaseSnapshot("ord_seller", sellerOrder.buyerAccountId, sellerOrder.listingId);
    expect(sellerRelease).toEqual(buyerRelease);
    expect(sellerRelease).toEqual({
      purchaseLimit: "released",
      dayQuantity: 0,
      accountQuantity: 0,
      capacity: "released",
    });
  });

  describe("a payment refunded in full", () => {
    const refundedAt = "2026-09-09T23:00:00.000Z";
    const now = "2026-09-10T00:00:00.000Z";
    async function refund(orderId: string, at = refundedAt, status = "issued") {
      const handlers = buildOrderingMoneyTimelineProjectionHandlers(pools.ordering);
      const refundId = `rfd_${orderId}`;
      const deliver = (type: string, streamVersion: number, data: Record<string, unknown>) =>
        handlers[type]!({ type, streamVersion, data } as never);
      await deliver("payments.refund-requested", 1, {
        refundId,
        orderIds: [orderId],
        paymentId: "pay_1",
        amount: "24.99",
        currencyCode: "usd",
        requestedAt: at,
      });
      if (status !== "issued") return;
      await deliver("payments.refund-issued", 2, { refundId, issuedAt: at });
      await deliver("payments.payment-refunded", 3, {
        refundedOrderAmounts: [{ orderId, amount: "24.99" }],
        currencyCode: "usd",
        refundedAt: at,
      });
    }
    const run = (inFull = true, limit = 100) =>
      services.cancelOrdersRefundedInFull({ now, limit, readOrderRefundedInFull: async () => inFull }, context);

    it("cancels the order once and gives the buyer's limit back", async () => {
      const order = await createOrder("ord_refunded", "ready-for-fulfillment");
      await seedReleaseClaims(order);
      await applyShipmentCreated("ord_refunded");
      await refund("ord_refunded", refundedAt, "requested");
      await expect(run()).resolves.toEqual({ checked: 0, cancelled: 0, kept: 0, failed: 0 });
      await refund("ord_refunded");

      await expect(run()).resolves.toEqual({ checked: 1, cancelled: 1, kept: 0, failed: 0 });
      // The order's page has not caught up yet: a second pass changes nothing.
      await expect(run()).resolves.toMatchObject({ cancelled: 0, failed: 0 });

      const events = await cancellationEvents(order.streamId);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({
        reason: "support-cancel-order",
        statusBeforeCancellation: "ready-for-fulfillment",
      });
      expect(await releaseSnapshot("ord_refunded", order.buyerAccountId, order.listingId)).toMatchObject({
        purchaseLimit: "released",
        accountQuantity: 0,
      });
    });

    it.each([
      ["packing began", async () => applyShipmentState("ord_kept", "fulfillment.shipment.packing-started")],
      ["it was packed", async () => applyShipmentState("ord_kept", "fulfillment.shipment.package-prepared")],
      ["it was shipped", async () => applyShipmentState("ord_kept", "fulfillment.shipment.dispatched")],
      ["its shipment is not known yet", async () => undefined],
      ["it was refunded just now", async () => applyShipmentCreated("ord_kept"), "2026-09-09T23:59:30.000Z"],
    ])("leaves the order alone when %s", async (_name, arrange, at = refundedAt) => {
      const order = await createOrder("ord_kept", "ready-for-fulfillment");
      await arrange();
      await refund("ord_kept", at);

      await expect(run()).resolves.toMatchObject({ checked: 0, cancelled: 0 });
      expect(await cancellationEvents(order.streamId)).toHaveLength(0);
    });

    it("leaves the order alone when packing begins while Payments is asked", async () => {
      const order = await createOrder("ord_kept", "ready-for-fulfillment");
      await applyShipmentCreated("ord_kept");
      await refund("ord_kept");
      const readOrderRefundedInFull = async () => {
        await applyShipmentState("ord_kept", "fulfillment.shipment.packing-started");
        return true;
      };
      await expect(services.cancelOrdersRefundedInFull({ now, readOrderRefundedInFull }, context)).resolves.toEqual({
        checked: 1,
        cancelled: 0,
        kept: 0,
        failed: 0,
      });
      expect(await cancellationEvents(order.streamId)).toHaveLength(0);
    });

    it("keeps partly refunded orders without holding back later ones, and goes on past a failure", async () => {
      const orders = [];
      for (const orderId of ["ord_a", "ord_b", "ord_c"]) {
        orders.push(await createOrder(orderId, "ready-for-fulfillment"));
        await applyShipmentCreated(orderId);
        await refund(orderId);
      }
      await expect(run(false, 2)).resolves.toMatchObject({ checked: 2, kept: 2, cancelled: 0 });
      await expect(run(false, 2)).resolves.toMatchObject({ checked: 1, kept: 1, cancelled: 0 });
      for (const { streamId } of orders) expect(await cancellationEvents(streamId)).toHaveLength(0);

      const readOrderRefundedInFull = async ({ orderId }: Readonly<{ orderId: string }>) => {
        if (orderId === "ord_a") throw new Error("Payments did not answer.");
        return orderId === "ord_c";
      };
      await expect(services.cancelOrdersRefundedInFull({ now, readOrderRefundedInFull }, context)).resolves.toEqual({
        checked: 3,
        cancelled: 1,
        kept: 1,
        failed: 1,
      });
    });
  });

  describe("a payment lost in a dispute", () => {
    const from = "2026-09-01T00:00:00.000Z";
    const now = "2026-09-10T00:00:00.000Z";
    async function dispute(orderIds: readonly string[], state: string, disputedAt: string, providerDisputeId = "du_1") {
      await buildOrderingPaymentDisputeProjectionHandlers(pools.ordering)["payments.payment-disputed"]!({
        type: "payments.payment-disputed",
        data: { paymentId: "pay_1", orderIds, providerDisputeId, disputeLifecycleState: state, disputedAt },
      } as never);
    }
    const run = (coverage: "whole" | "part" | "not-lost" = "whole", limit = 100) =>
      services.cancelOrdersLostInDispute({ from, now, limit, readLostPaymentCoverage: async () => coverage }, context);

    it("cancels the order once and gives the buyer's limit back", async () => {
      const order = await createOrder("ord_lost", "ready-for-fulfillment");
      await seedReleaseClaims(order);
      await applyShipmentCreated("ord_lost");
      await dispute(["ord_lost"], "created", "2026-08-25T00:00:00.000Z");
      await expect(run()).resolves.toMatchObject({ checked: 0, cancelled: 0 });
      await dispute(["ord_lost"], "lost", "2026-09-05T00:00:00.000Z");

      await expect(run()).resolves.toMatchObject({ checked: 1, cancelled: 1, failed: 0 });
      // The order's page has not caught up yet: a second pass changes nothing.
      await expect(run()).resolves.toMatchObject({ cancelled: 0, failed: 0 });

      const events = await cancellationEvents(order.streamId);
      expect(events).toHaveLength(1);
      expect(events[0]?.payload).toMatchObject({
        reason: "payment-dispute-lost",
        statusBeforeCancellation: "ready-for-fulfillment",
      });
      expect(events[0]?.payload).not.toHaveProperty("packingStartedAt");
      expect(await releaseSnapshot("ord_lost", order.buyerAccountId, order.listingId)).toMatchObject({
        purchaseLimit: "released",
        accountQuantity: 0,
      });
    });

    it.each([
      "fulfillment.shipment.packing-started",
      "fulfillment.shipment.package-prepared",
      "fulfillment.shipment.label-attached",
    ] as const)("says that packing had begun after %s", async (state) => {
      const order = await createOrder("ord_packed", "ready-for-fulfillment");
      await applyShipmentState("ord_packed", state);
      await dispute(["ord_packed"], "lost", "2026-09-05T00:00:00.000Z");

      await expect(run()).resolves.toMatchObject({ cancelled: 1 });

      expect((await cancellationEvents(order.streamId))[0]?.payload).toMatchObject({ packingStartedAt: occurredAt });
    });

    it.each([
      ["it was shipped", async () => applyShipmentState("ord_kept", "fulfillment.shipment.dispatched"), "lost", 5],
      ["its shipment is not known yet", async () => undefined, "lost", 5],
      ["it was won", async () => applyShipmentCreated("ord_kept"), "won", 5],
      ["it ended just now", async () => applyShipmentCreated("ord_kept"), "lost", 10],
      ["it ended before the start", async () => applyShipmentCreated("ord_kept"), "lost", -5],
      [
        "another dispute is open",
        async () => {
          await applyShipmentCreated("ord_kept");
          await dispute(["ord_kept"], "created", "2026-09-06T00:00:00.000Z", "du_2");
        },
        "lost",
        5,
      ],
    ])("leaves the order alone when %s", async (_name, arrange, state, day) => {
      const order = await createOrder("ord_kept", "ready-for-fulfillment");
      await arrange();
      await dispute(["ord_kept"], state, new Date(Date.UTC(2026, 8, day)).toISOString());

      await expect(run()).resolves.toMatchObject({ checked: 0, cancelled: 0 });
      expect(await cancellationEvents(order.streamId)).toHaveLength(0);
    });

    it("keeps an order for staff when only a part of its payment was lost, without holding back later ones", async () => {
      const orders = [];
      for (const orderId of ["ord_a", "ord_b", "ord_c"]) {
        orders.push(await createOrder(orderId, "ready-for-fulfillment"));
        await applyShipmentCreated(orderId);
      }
      await dispute(["ord_a", "ord_b", "ord_c"], "lost", "2026-09-05T00:00:00.000Z");

      await expect(run("part", 2)).resolves.toMatchObject({ keptForStaff: ["ord_a", "ord_b"], cancelled: 0 });
      await expect(run("part", 2)).resolves.toMatchObject({ keptForStaff: ["ord_c"] });
      await expect(run("not-lost", 2)).resolves.toMatchObject({ waiting: ["ord_a", "ord_b"], cancelled: 0 });
      for (const { streamId } of orders) expect(await cancellationEvents(streamId)).toHaveLength(0);
    });

    it("goes on with the other orders when Payments can't answer for one", async () => {
      for (const orderId of ["ord_a", "ord_b"]) {
        await createOrder(orderId, "ready-for-fulfillment");
        await applyShipmentCreated(orderId);
      }
      await dispute(["ord_a", "ord_b"], "lost", "2026-09-05T00:00:00.000Z");
      const result = await services.cancelOrdersLostInDispute(
        {
          from,
          now,
          readLostPaymentCoverage: async ({ orderId }) => {
            if (orderId === "ord_a") throw new Error("Payments did not answer.");
            return "whole";
          },
        },
        context,
      );
      expect(result).toMatchObject({ checked: 2, cancelled: 1, failed: 1 });
    });
  });
});
