import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { TransportEvent } from "@chase-sets/event-core/transport";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as marketplaceModule } from "../../../index";
import { createSellerMetricsRuntime } from "../api/runtime";
import { MARKETPLACE_SELLER_BEHAVIORAL_METRICS_LAUNCH_POLICY_VALUE } from "../domain/behavioral-metrics-policy";
import { buildSellerMetricsPaymentDisputeProjectionHandlers } from "../integrations/source/payment-dispute-source";
import {
  buildSellerMetricsOrderSourceProjectionHandlers,
  buildSellerMetricsShipmentSourceProjectionHandlers,
  buildSellerMetricsSupportSourceProjectionHandlers,
} from "../integrations/source/source-projection";
import { refreshSellerBehavioralMetrics } from "../read-model/projection";
import {
  getSellerBehavioralMetricsChips,
  getSellerBehavioralMetricsSummary,
  listSellersWithMissingResponsibility,
} from "../read-model/queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["marketplace"] as const;
/** Within the period of every figure these tests compute from their July 2026 events. */
const readAt = "2026-07-05T00:00:00.000Z";

let sequence = 0;

function event(type: string, data: Record<string, unknown>): TransportEvent {
  sequence += 1;
  return buildTransportEvent(type, data, {
    id: `evt_${sequence}`,
    streamId: `stream_${sequence}`,
    globalPosition: String(sequence),
    tenantId: "tnt_test",
    audit: { performedByUserId: "usr_test", forAccountId: "acc_buyer" },
    timing: { occurredAt: "2026-07-01T00:00:00.000Z", recordedAt: "2026-07-01T00:00:00.000Z" },
  });
}

describeDb("marketplace seller behavioral-metrics SQL persistence boundary", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      databaseBaseUrl!,
      contextNames,
      "marketplace_seller_behavioral_metrics",
    );
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.marketplace.query(marketplaceModule.schemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function buildHandlers(pool: PgTransactionalPool) {
    return {
      order: buildSellerMetricsOrderSourceProjectionHandlers(pool),
      shipment: buildSellerMetricsShipmentSourceProjectionHandlers(pool),
      support: buildSellerMetricsSupportSourceProjectionHandlers(pool),
    };
  }

  async function createOrder(
    handlers: ReturnType<typeof buildHandlers>,
    orderId: string,
    sellerAccountId = "acc_seller",
  ) {
    await handlers.order["ordering.order.created"]!(event("ordering.order.created", { orderId, sellerAccountId }));
  }

  async function resolveSupport(
    handlers: ReturnType<typeof buildHandlers>,
    input: Readonly<{
      supportRequestId: string;
      orderId: string;
      flowType: string;
      resolutionType: string;
      responsibility?: string;
      resolvedAt?: string;
      sellerAccountId?: string;
    }>,
  ) {
    await handlers.support["support.support-request.resolved"]!(
      event("support.support-request.resolved", {
        supportRequestId: input.supportRequestId,
        orderId: input.orderId,
        sellerAccountId: input.sellerAccountId ?? "acc_seller",
        flowType: input.flowType,
        resolution: {
          resolutionType: input.resolutionType,
          // `responsibility` intentionally omitted when undefined -- mirrors a
          // legacy pre-responsibility resolved event carrying no fact.
          ...(input.responsibility === undefined ? {} : { responsibility: input.responsibility }),
          resolvedAt: input.resolvedAt ?? "2026-07-02T00:00:00.000Z",
        },
      }),
    );
  }

  it("computes on-time-shipment rate from ready-for-fulfillment to dispatch against the policy's dispatch window", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    // Order A: ready at T0, dispatched 24h later -- within the 48h default window (on time).
    await createOrder(handlers, "ord_a");
    await handlers.order["ordering.order.ready-for-fulfillment-recorded"]!(
      event("ordering.order.ready-for-fulfillment-recorded", {
        orderId: "ord_a",
        readyForFulfillmentAt: "2026-07-01T00:00:00.000Z",
      }),
    );
    await handlers.shipment["fulfillment.shipment.created"]!(
      event("fulfillment.shipment.created", {
        shipmentId: "shp_a",
        orderId: "ord_a",
        sellerAccountId: "acc_seller",
        createdAt: "2026-07-01T00:00:00.000Z",
      }),
    );
    await handlers.shipment["fulfillment.shipment.dispatched"]!(
      event("fulfillment.shipment.dispatched", { shipmentId: "shp_a", dispatchedAt: "2026-07-02T00:00:00.000Z" }),
    );

    // Order B: ready at T0, dispatched 72h later -- past the 48h default window (late).
    await createOrder(handlers, "ord_b");
    await handlers.order["ordering.order.ready-for-fulfillment-recorded"]!(
      event("ordering.order.ready-for-fulfillment-recorded", {
        orderId: "ord_b",
        readyForFulfillmentAt: "2026-07-01T00:00:00.000Z",
      }),
    );
    await handlers.shipment["fulfillment.shipment.created"]!(
      event("fulfillment.shipment.created", {
        shipmentId: "shp_b",
        orderId: "ord_b",
        sellerAccountId: "acc_seller",
        createdAt: "2026-07-01T00:00:00.000Z",
      }),
    );
    await handlers.shipment["fulfillment.shipment.dispatched"]!(
      event("fulfillment.shipment.dispatched", { shipmentId: "shp_b", dispatchedAt: "2026-07-04T00:00:00.000Z" }),
    );

    const summary = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);
    expect(summary?.shipments_dispatched_count).toBe(2);
    expect(summary?.shipments_on_time_count).toBe(1);
    expect(summary?.on_time_shipment_rate).toBe("0.5000");
  });

  describe("while a payment dispute holds an order", () => {
    const on = (day: number) => `2026-07-${String(day).padStart(2, "0")}T00:00:00.000Z`;
    type Report = Readonly<{ state: string; day: number; message?: string }>;
    const report = ({ state, day, message }: Report) =>
      buildSellerMetricsPaymentDisputeProjectionHandlers(pools.marketplace)["payments.payment-disputed"]!(
        event("payments.payment-disputed", {
          paymentId: "pay_1",
          orderIds: ["ord_held", "ord_unknown"],
          providerDisputeId: "du_1",
          disputeLifecycleState: state,
          disputeMessage: message ?? null,
          disputedAt: on(day),
        }),
      );
    const read = () => getSellerBehavioralMetricsSummary(pools.marketplace, "acc_seller", on(20));
    const opened: Report = { state: "created", day: 2 };
    const won: Report = { state: "won", day: 10 };

    it.each<[string, readonly Report[], number, number]>([
      ["counts the time to ship from the win", [opened, won], 11, 1],
      ["still counts a parcel that left too long after the win", [opened, won], 13, 0],
      ["gives no time for a dispute that is still open", [opened], 11, 0],
      ["gives no time for a dispute won after the parcel left", [opened, won], 9, 0],
      [
        "gives no time for a question of the bank that never became a dispute",
        [
          { state: "created", day: 2, message: "warning_needs_response" },
          { state: "won", day: 10, message: "warning_closed" },
        ],
        11,
        0,
      ],
    ])("%s", async (_name, reports, dispatchedOn, onTime) => {
      const handlers = buildHandlers(pools.marketplace);
      await createOrder(handlers, "ord_held");
      await handlers.order["ordering.order.ready-for-fulfillment-recorded"]!(
        event("ordering.order.ready-for-fulfillment-recorded", { orderId: "ord_held", readyForFulfillmentAt: on(1) }),
      );
      const shipment = { shipmentId: "shp_held", orderId: "ord_held", sellerAccountId: "acc_seller" };
      await handlers.shipment["fulfillment.shipment.created"]!(
        event("fulfillment.shipment.created", { ...shipment, createdAt: on(1) }),
      );
      await handlers.shipment["fulfillment.shipment.dispatched"]!(
        event("fulfillment.shipment.dispatched", { shipmentId: "shp_held", dispatchedAt: on(dispatchedOn) }),
      );
      const counts = { shipments_dispatched_count: 1, shipments_on_time_count: onTime };

      // The reports of Payments can come after the parcel left, and in any order.
      for (const next of [...reports].reverse()) await report(next);
      expect(await read()).toMatchObject(counts);
      for (const next of reports) await report(next);
      expect(await read()).toMatchObject(counts);
    });

    it.each<[string, readonly Report[], number]>([
      ["during an open dispute", [opened], 0],
      ["during a dispute that was won later", [opened, won], 0],
      ["after a dispute was lost in part", [opened, { state: "lost", day: 4 }], 0],
      ["before the dispute", [{ state: "created", day: 6 }], 1],
      ["after the win", [opened, { state: "won", day: 4 }], 1],
      ["while the bank only asks", [{ state: "created", day: 2, message: "warning_needs_response" }], 1],
    ])("judges a seller's cancellation %s", async (_name, reports, counted) => {
      const handlers = buildHandlers(pools.marketplace);
      await createOrder(handlers, "ord_held");
      for (const next of reports) await report(next);
      await handlers.order["ordering.order.cancelled"]!(
        event("ordering.order.cancelled", { orderId: "ord_held", cancelledAt: on(5), reason: "seller-cancelled" }),
      );
      expect(await read()).toMatchObject({ orders_created_count: 1, seller_cancelled_count: counted });
    });
  });

  it("attributes cancellation rate only to seller-cancelled orders, not buyer- or system-cancelled ones", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    await createOrder(handlers, "ord_seller_cancel");
    await handlers.order["ordering.order.cancelled"]!(
      event("ordering.order.cancelled", {
        orderId: "ord_seller_cancel",
        cancelledAt: "2026-07-02T00:00:00.000Z",
        reason: "seller-cancelled",
      }),
    );

    await createOrder(handlers, "ord_buyer_cancel");
    await handlers.order["ordering.order.cancelled"]!(
      event("ordering.order.cancelled", {
        orderId: "ord_buyer_cancel",
        cancelledAt: "2026-07-02T00:00:00.000Z",
        reason: "buyer-cancelled",
      }),
    );

    await createOrder(handlers, "ord_payment_deadline");
    await handlers.order["ordering.order.cancelled"]!(
      event("ordering.order.cancelled", {
        orderId: "ord_payment_deadline",
        cancelledAt: "2026-07-02T00:00:00.000Z",
        reason: "payment-deadline",
      }),
    );

    await createOrder(handlers, "ord_not_cancelled");

    const summary = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);
    expect(summary?.orders_created_count).toBe(4);
    expect(summary?.seller_cancelled_count).toBe(1);
    expect(summary?.cancellation_rate).toBe("0.2500");
  });

  it("counts only seller-responsible outcomes, excluding carrier, buyer, and undetermined causes regardless of remedy", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    // Seller-misdescription refund -- seller responsible, counts.
    await createOrder(handlers, "ord_seller_refund");
    await resolveSupport(handlers, {
      supportRequestId: "sup_seller_refund",
      orderId: "ord_seller_refund",
      flowType: "product-not-as-described",
      resolutionType: "full-refund",
      responsibility: "seller",
    });

    // Carrier-loss refund -- carrier responsible, excluded even though a refund was issued.
    await createOrder(handlers, "ord_carrier_refund");
    await resolveSupport(handlers, {
      supportRequestId: "sup_carrier_refund",
      orderId: "ord_carrier_refund",
      flowType: "product-not-received",
      resolutionType: "full-refund",
      responsibility: "carrier",
    });

    // Buyer-remorse return refund -- buyer responsible, excluded.
    await createOrder(handlers, "ord_buyer_remorse");
    await resolveSupport(handlers, {
      supportRequestId: "sup_buyer_remorse",
      orderId: "ord_buyer_remorse",
      flowType: "return-request",
      resolutionType: "return-for-refund",
      responsibility: "buyer",
    });

    // Undetermined outcome -- excluded.
    await createOrder(handlers, "ord_undetermined");
    await resolveSupport(handlers, {
      supportRequestId: "sup_undetermined",
      orderId: "ord_undetermined",
      flowType: "product-damaged",
      resolutionType: "partial-refund",
      responsibility: "undetermined",
    });

    const summary = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);
    expect(summary?.orders_created_count).toBe(4);
    expect(summary?.disputes_resolved_count).toBe(4);
    expect(summary?.disputes_against_seller_count).toBe(1);
    expect(summary?.dispute_rate).toBe("0.2500");
    expect(summary?.missing_responsibility_count).toBe(0);
  });

  it("counts a seller-responsible outcome once whether the remedy is refund, replacement, or no monetary remedy", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    await createOrder(handlers, "ord_replacement");
    await resolveSupport(handlers, {
      supportRequestId: "sup_replacement",
      orderId: "ord_replacement",
      flowType: "product-not-as-described",
      resolutionType: "replacement",
      responsibility: "seller",
    });

    await createOrder(handlers, "ord_no_remedy");
    await resolveSupport(handlers, {
      supportRequestId: "sup_no_remedy",
      orderId: "ord_no_remedy",
      flowType: "product-not-as-described",
      resolutionType: "no-action",
      responsibility: "seller",
    });

    const summary = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);
    expect(summary?.disputes_against_seller_count).toBe(2);
  });

  it("counts an order at most once even with multiple seller-responsible resolved requests", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    await createOrder(handlers, "ord_multi");
    await resolveSupport(handlers, {
      supportRequestId: "sup_multi_a",
      orderId: "ord_multi",
      flowType: "product-not-as-described",
      resolutionType: "full-refund",
      responsibility: "seller",
    });
    await resolveSupport(handlers, {
      supportRequestId: "sup_multi_b",
      orderId: "ord_multi",
      flowType: "product-damaged",
      resolutionType: "partial-refund",
      responsibility: "seller",
    });

    const summary = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);
    expect(summary?.orders_created_count).toBe(1);
    expect(summary?.disputes_resolved_count).toBe(2);
    expect(summary?.disputes_against_seller_count).toBe(1);
    expect(summary?.dispute_rate).toBe("1.0000");
  });

  it("excludes legacy resolutions with no responsibility fact and reports them as a missing-responsibility signal", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    // A pre-responsibility (legacy) refund carrying no responsibility fact.
    await createOrder(handlers, "ord_legacy_refund");
    await resolveSupport(handlers, {
      supportRequestId: "sup_legacy_refund",
      orderId: "ord_legacy_refund",
      flowType: "product-not-as-described",
      resolutionType: "full-refund",
      // responsibility omitted
    });

    const summary = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);
    expect(summary?.disputes_against_seller_count).toBe(0);
    expect(summary?.dispute_rate).toBe("0.0000");
    expect(summary?.missing_responsibility_count).toBe(1);

    const health = await listSellersWithMissingResponsibility(pool);
    expect(health).toEqual([
      { seller_account_id: "acc_seller", missing_responsibility_count: 1, computed_at: expect.any(String) },
    ]);
  });

  it("converges to the same buckets across duplicate delivery and an authorized responsibility correction", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    await createOrder(handlers, "ord_correct");

    // Initial resolution attributes the seller.
    await resolveSupport(handlers, {
      supportRequestId: "sup_correct",
      orderId: "ord_correct",
      flowType: "product-not-received",
      resolutionType: "full-refund",
      responsibility: "seller",
    });
    // Duplicate delivery of the same event -- must not double-count.
    await resolveSupport(handlers, {
      supportRequestId: "sup_correct",
      orderId: "ord_correct",
      flowType: "product-not-received",
      resolutionType: "full-refund",
      responsibility: "seller",
    });

    let summary = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);
    expect(summary?.disputes_resolved_count).toBe(1);
    expect(summary?.disputes_against_seller_count).toBe(1);

    // An authorized correction re-attributes the same request to the carrier.
    await resolveSupport(handlers, {
      supportRequestId: "sup_correct",
      orderId: "ord_correct",
      flowType: "product-not-received",
      resolutionType: "full-refund",
      responsibility: "carrier",
    });

    summary = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);
    expect(summary?.disputes_resolved_count).toBe(1);
    expect(summary?.disputes_against_seller_count).toBe(0);
    expect(summary?.dispute_rate).toBe("0.0000");
  });

  it("repairs refund-inferred stale rows when the v2 support subscription replays", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    await createOrder(handlers, "ord_replayed");
    await pool.query(
      `INSERT INTO marketplace_seller_metrics_support_request_sources (
         support_request_id, order_id, seller_account_id, resolution_type, flow_type,
         responsibility, resolved_at, updated_at
       ) VALUES (
         'sup_replayed', 'ord_replayed', 'acc_seller', 'full-refund', 'product-not-received',
         NULL, '2026-07-02T00:00:00.000Z', '2026-07-02T00:00:00.000Z'
       )`,
    );
    await pool.query(
      `UPDATE marketplace_seller_metrics_summary_pages
       SET disputes_resolved_count = 1,
           disputes_against_seller_count = 1,
           dispute_rate = 1,
           missing_responsibility_count = 0
       WHERE seller_account_id = 'acc_seller'`,
    );

    await resolveSupport(handlers, {
      supportRequestId: "sup_replayed",
      orderId: "ord_replayed",
      flowType: "product-not-received",
      resolutionType: "full-refund",
      responsibility: "carrier",
    });

    const source = await pool.query<{ responsibility: string | null }>(
      `SELECT responsibility
       FROM marketplace_seller_metrics_support_request_sources
       WHERE support_request_id = 'sup_replayed'`,
    );
    expect(source.rows).toEqual([{ responsibility: "carrier" }]);

    const summary = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);
    expect(summary?.disputes_resolved_count).toBe(1);
    expect(summary?.disputes_against_seller_count).toBe(0);
    expect(summary?.dispute_rate).toBe("0.0000");
    expect(summary?.missing_responsibility_count).toBe(0);
  });

  it("rebuilds identical buckets when the same source events are replayed after a schema reset", async () => {
    const pool = pools.marketplace;

    async function project(handlers: ReturnType<typeof buildHandlers>) {
      await createOrder(handlers, "ord_r1");
      await resolveSupport(handlers, {
        supportRequestId: "sup_r1",
        orderId: "ord_r1",
        flowType: "product-not-as-described",
        resolutionType: "full-refund",
        responsibility: "seller",
      });
      await createOrder(handlers, "ord_r2");
      await resolveSupport(handlers, {
        supportRequestId: "sup_r2",
        orderId: "ord_r2",
        flowType: "product-not-received",
        resolutionType: "full-refund",
        responsibility: "carrier",
      });
    }

    await project(buildHandlers(pool));
    const first = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);

    await resetMultiContextTestSchemas(pools);
    await pool.query(marketplaceModule.schemaSql);

    await project(buildHandlers(pool));
    const rebuilt = await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt);

    expect(rebuilt?.orders_created_count).toBe(first?.orders_created_count);
    expect(rebuilt?.disputes_resolved_count).toBe(first?.disputes_resolved_count);
    expect(rebuilt?.disputes_against_seller_count).toBe(first?.disputes_against_seller_count);
    expect(rebuilt?.dispute_rate).toBe(first?.dispute_rate);
    expect(rebuilt?.disputes_against_seller_count).toBe(1);
  });

  it("gates buyer-facing chips to null under the display threshold and returns booleans once past it", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);

    for (let index = 0; index < 5; index += 1) {
      await createOrder(handlers, `ord_low_${index}`);
    }

    const belowThreshold = await getSellerBehavioralMetricsChips(pool, "acc_seller", 10, readAt);
    expect(belowThreshold).toEqual({
      sellerAccountId: "acc_seller",
      shipsOnTime: null,
      lowCancellationRate: null,
      lowDisputeRate: null,
    });

    for (let index = 5; index < 12; index += 1) {
      await createOrder(handlers, `ord_low_${index}`);
    }

    const aboveThreshold = await getSellerBehavioralMetricsChips(pool, "acc_seller", 10, readAt);
    expect(aboveThreshold.sellerAccountId).toBe("acc_seller");
    expect(aboveThreshold.lowCancellationRate).toBe(true);
    expect(aboveThreshold.lowDisputeRate).toBe(true);
    // No shipments dispatched at all yet -- ships-on-time stays gated on its own (shipment) denominator.
    expect(aboveThreshold.shipsOnTime).toBeNull();
  });

  it("stops showing a dormant seller's figures once the period they were computed for has passed", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);
    for (let index = 0; index < 12; index += 1) {
      await createOrder(handlers, `ord_dormant_${index}`);
    }

    // The figures were computed at 2026-07-01, so 2026-09-29 is the last instant of their 90 days.
    const lastInstant = "2026-09-29T00:00:00.000Z";
    expect(await getSellerBehavioralMetricsSummary(pool, "acc_seller", lastInstant)).toMatchObject({
      orders_created_count: 12,
      cancellation_rate: "0.0000",
    });
    expect(await getSellerBehavioralMetricsChips(pool, "acc_seller", 10, lastInstant)).toMatchObject({
      lowCancellationRate: true,
      lowDisputeRate: true,
    });

    const afterPeriod = "2026-09-29T00:00:00.001Z";
    expect(await getSellerBehavioralMetricsSummary(pool, "acc_seller", afterPeriod)).toMatchObject({
      seller_account_id: "acc_seller",
      window_days: 90,
      orders_created_count: 0,
      cancellation_rate: null,
      shipments_dispatched_count: 0,
      on_time_shipment_rate: null,
      disputes_resolved_count: 0,
      dispute_rate: null,
      computed_at: afterPeriod,
    });
    const noChips = {
      sellerAccountId: "acc_seller",
      shipsOnTime: null,
      lowCancellationRate: null,
      lowDisputeRate: null,
    };
    expect(await getSellerBehavioralMetricsChips(pool, "acc_seller", 10, afterPeriod)).toEqual(noChips);

    // The services read the current time, which is always past the period of July 2026 events.
    const services = createSellerMetricsRuntime({
      db: pool,
      policies: {
        resolvePolicy: (async () => ({
          value: MARKETPLACE_SELLER_BEHAVIORAL_METRICS_LAUNCH_POLICY_VALUE,
        })) as never,
      },
    });
    expect(await services.getOwnBehavioralMetrics("acc_seller")).toMatchObject({
      window_days: 90,
      orders_created_count: 0,
      cancellation_rate: null,
    });
    expect(await services.getPublicBehavioralMetricsChips("acc_seller")).toEqual(noChips);
  });

  it("keeps counting recent orders when a replay last computed the figures at an older event", async () => {
    const pool = pools.marketplace;
    const handlers = buildHandlers(pool);
    await createOrder(handlers, "ord_recent");
    await resolveSupport(handlers, {
      supportRequestId: "sup_old",
      orderId: "ord_old",
      flowType: "product-not-received",
      resolutionType: "full-refund",
      responsibility: "carrier",
      resolvedAt: "2026-03-01T00:00:00.000Z",
    });

    expect(await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt)).toMatchObject({
      orders_created_count: 1,
      cancellation_rate: "0.0000",
      disputes_resolved_count: 0,
    });
  });

  it("reads only the rows inside the period when it recomputes a seller", async () => {
    const pool = pools.marketplace;
    await pool.query(
      `INSERT INTO marketplace_seller_metrics_order_sources
         (order_id, seller_account_id, created_at, ready_for_fulfillment_at, updated_at)
       SELECT 'ord_' || n, 'acc_seller', at, at, at
       FROM (SELECT n, '2026-07-01T00:00:00Z'::timestamptz - make_interval(days => n * 30) AS at
             FROM generate_series(0, 39) AS n) AS history`,
    );
    await pool.query(
      `INSERT INTO marketplace_seller_metrics_shipment_sources
         (shipment_id, order_id, seller_account_id, created_at, dispatched_at, updated_at)
       SELECT 'shp_' || order_id, order_id, seller_account_id, created_at,
              CASE WHEN order_id = 'ord_1' THEN NULL ELSE created_at END, created_at
       FROM marketplace_seller_metrics_order_sources`,
    );
    await pool.query(
      `INSERT INTO marketplace_seller_metrics_support_request_sources
         (support_request_id, order_id, seller_account_id, responsibility, resolved_at, updated_at)
       SELECT 'sup_' || order_id, order_id, seller_account_id, 'seller', created_at, created_at
       FROM marketplace_seller_metrics_order_sources`,
    );

    const reads: { text: string; values: readonly unknown[] }[] = [];
    await refreshSellerBehavioralMetrics(
      {
        query: ((text: string, values: readonly unknown[] = []) => {
          if (text.trimStart().startsWith("SELECT")) reads.push({ text, values });
          return pool.query(text, values as unknown[]);
        }) as PgTransactionalPool["query"],
      },
      "acc_seller",
      "2026-07-01T00:00:00.000Z",
    );

    // Orders 0, 30, 60 and 90 days old are inside the 90 days; the order 30 days old has not shipped.
    expect(await getSellerBehavioralMetricsSummary(pool, "acc_seller", readAt)).toMatchObject({
      orders_created_count: 4,
      shipments_dispatched_count: 3,
      shipments_on_time_count: 3,
      disputes_resolved_count: 4,
    });

    type Plan = { "Relation Name"?: string; "Actual Rows": number; "Rows Removed by Filter"?: number; Plans?: Plan[] };
    const scanned: Record<string, number> = {};
    const visit = (plan: Plan, driving: boolean) => {
      if (plan["Relation Name"] && driving) {
        scanned[plan["Relation Name"]] = plan["Actual Rows"] + (plan["Rows Removed by Filter"] ?? 0);
      }
      // The second input of the shipment read's join looks its orders up by id.
      plan.Plans?.forEach((child, index) => visit(child, driving && index === 0));
    };
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      // Forty rows fit one page, so without these the planner never needs an index.
      await client.query("SET LOCAL enable_seqscan = off");
      await client.query("SET LOCAL enable_hashjoin = off");
      await client.query("SET LOCAL enable_mergejoin = off");
      for (const read of reads) {
        const explained = await client.query<{ "QUERY PLAN": [{ Plan: Plan }] }>(
          `EXPLAIN (ANALYZE, FORMAT JSON) ${read.text}`,
          read.values as unknown[],
        );
        visit(explained.rows[0]!["QUERY PLAN"][0].Plan, true);
      }
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
    expect(scanned).toEqual({
      marketplace_seller_metrics_order_sources: 4,
      marketplace_seller_metrics_shipment_sources: 3,
      marketplace_seller_metrics_support_request_sources: 4,
    });
  });
});
