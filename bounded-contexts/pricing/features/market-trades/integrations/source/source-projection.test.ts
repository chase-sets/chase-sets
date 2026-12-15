import { describe, expect, it } from "vitest";
import { buildPricingMarketTradesProjectionHandlers } from "./source-projection";
import { shippingEvidenceHandlers } from "./shipping-evidence";

type QueryCall = Readonly<{ sql: string; params: readonly unknown[] }>;

function createRecordingDb() {
  const calls: QueryCall[] = [];
  return {
    calls,
    db: {
      query: async (sql: string, params?: readonly unknown[]) => {
        calls.push({ sql, params: params ?? [] });
        return { rows: [] };
      },
    },
  };
}

describe("pricing market-trades source projection", () => {
  it("rejects duplicate or non-Stripe payouts and projects disputes, voids and shipment cancellations", async () => {
    const { calls, db } = createRecordingDb();
    const handlers = shippingEvidenceHandlers(db);
    const send = (type: string, data: object) =>
      handlers[type]!({
        id: type,
        type,
        data,
        streamVersion: 7,
        timing: { recordedAt: "2026-01-01T00:00:00Z" },
      } as never);
    const payout = { orderId: "order", sellerAccountId: "seller", sellerShippingPayoutAmount: "1.00" };
    const capture = { orderIds: ["order"], currencyCode: "usd" };
    await send("payments.payment-captured", { ...capture, processorName: "stripe", sellerPayouts: [payout, payout] });
    await send("payments.payment-captured", { ...capture, processorName: "fake", sellerPayouts: [payout] });
    expect(calls).toHaveLength(0);
    await send("payments.payment-disputed", { orderIds: ["order", "order2"] });
    await send("fulfillment.shipment.label-voided", { shipmentId: "shipment" });
    await send("fulfillment.shipment.cancelled", { shipmentId: "shipment" });
    expect(calls.map(({ params }) => [params[0], JSON.parse(String(params[2]))])).toEqual([
      ["order", { kind: "excluded" }],
      ["order2", { kind: "excluded" }],
      ["shipment", { kind: "void", shipmentId: "shipment", version: 7 }],
      ["shipment", { kind: "excluded", shipmentId: "shipment" }],
    ]);
  });
  it.each([
    [2, 1],
    [1, 2],
    [2, 2],
  ])("does not guess a package for a plan with count %i and %i entries", async (packageCount, entries) => {
    const { calls, db } = createRecordingDb();
    await shippingEvidenceHandlers(db)["fulfillment.shipment.created"]!({
      id: "event",
      timing: { recordedAt: "2026-01-01T00:00:00Z" },
      data: {
        shipmentId: "s",
        orderId: "o",
        sellerAccountId: "seller",
        lines: [{ orderLineId: "l", quantity: 1 }],
        shippingPlanSnapshot: {
          packageCount,
          packages: Array.from({ length: entries }, (_, i) => ({ packageId: "p" + i })),
        },
      },
    } as never);
    expect(JSON.parse(String(calls[0]!.params[2])).packageId).toBeNull();
  });
  it("records only native payout, package membership and hashed production labels; test labels disqualify the shipment", async () => {
    const { calls, db } = createRecordingDb();
    const handlers = shippingEvidenceHandlers(db);
    const send = async (type: string, data: object) =>
      handlers[type]!({
        id: "event",
        type,
        data,
        streamVersion: 3,
        timing: { recordedAt: "2026-01-01T00:00:00Z" },
      } as never);
    await send("payments.payment-captured", {
      orderIds: ["order", "order"],
      processorName: "stripe",
      currencyCode: "usd",
      buyerAccountId: "private-buyer",
      sellerPayouts: [{ orderId: "order", sellerAccountId: "seller", sellerShippingPayoutAmount: "1.23" }],
    });
    await send("fulfillment.shipment.created", {
      shipmentId: "shipment",
      orderId: "order",
      sellerAccountId: "seller",
      shippingDestinationSnapshot: "private-address",
      lines: [{ orderLineId: "line", quantity: 2, itemTitle: "private-item" }],
      shippingPlanSnapshot: { packageCount: 1, packages: [{ packageId: "pack" }] },
    });
    const label = {
      shipmentId: "shipment",
      postageProviderLabelId: "private-label",
      trackingIdentifier: "private-tracking",
      postageAmountCents: 246,
      postageCurrency: "usd",
    };
    await send("fulfillment.shipment.label-attached", { ...label, postageProviderMode: "test" });
    await send("fulfillment.shipment.label-attached", { ...label, postageProviderMode: "production" });
    await send("fulfillment.shipment.label-refund-status-recorded", { ...label, refundStatus: "refunded" });
    expect(JSON.stringify(calls)).not.toContain("private-");
    const rows = calls.map((call) => JSON.parse(String(call.params[2])));
    expect(rows).toEqual([
      { kind: "payout", seller: "seller", currency: "USD", shipping: 123 },
      {
        kind: "package",
        seller: "seller",
        shipmentId: "shipment",
        packageId: "pack",
        members: [{ lineId: "line", quantity: 2 }],
      },
      { kind: "excluded", shipmentId: "shipment" },
      {
        kind: "label",
        version: 3,
        shipmentId: "shipment",
        currency: "USD",
        cents: 246,
        label: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
      { kind: "refund", shipmentId: "shipment", refunded: true, label: rows[3].label },
    ]);
  });
  it("uses the Payments capture fact for order-keyed denomination and sold-day rederivation", async () => {
    const { calls, db } = createRecordingDb();
    const handlers = buildPricingMarketTradesProjectionHandlers(db);
    await handlers["payments.payment-captured"]?.({
      type: "payments.payment-captured",
      streamId: "payments.payment-pay_1",
      data: {
        orderIds: ["ord_1", "ord_2"],
        currencyCode: "usd",
        capturedAt: "2026-07-01T09:05:00.000Z",
      },
      timing: { recordedAt: "2026-07-01T09:05:00.000Z" },
    } as never);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.sql).toContain("upper($2)");
    expect(calls[0]?.sql).toContain("pricing_market_trade_denominations");
    expect(calls[1]?.sql).toContain("trade.currency_code IS DISTINCT FROM denomination.currency_code");
    expect(calls[1]?.sql).toContain("pricing_market_trade_rollup_rederive_queue");
    expect(calls[0]?.params).toEqual([["ord_1", "ord_2"], "usd", "2026-07-01T09:05:00.000Z"]);
  });

  it("prints a pending trade row per order line, channel-attributed from order sourceType", async () => {
    const { calls, db } = createRecordingDb();
    const handlers = buildPricingMarketTradesProjectionHandlers(db);

    await handlers["ordering.order.created"]?.({
      type: "ordering.order.created",
      streamId: "ordering.order-ord_1",
      streamVersion: 1,
      data: {
        orderId: "ord_1",
        sourceType: "cart-checkout",
        buyerAccountId: "buyer_1",
        sellerAccountId: "seller_1",
        lines: [
          {
            lineId: "line_1",
            catalogItemId: "cat_1",
            productId: "prod_1",
            unitPriceAmount: "12.50",
            quantity: 2,
          },
        ],
      },
      timing: { recordedAt: "2026-07-01T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("pg_advisory_xact_lock");
    expect(calls[0]?.params).toEqual([["seller_1", "buyer_1"]]);
    expect(calls[1]?.sql).toContain("DELETE FROM pricing_market_trades");
    expect(calls[1]?.sql).toContain("NOT (line_id = ANY($2::text[]))");
    expect(calls[1]?.params).toEqual(["ord_1", ["line_1"]]);
    expect(calls[2]?.sql).toContain("INSERT INTO pricing_market_trades");
    expect(calls[2]?.sql).toContain("FROM pricing_market_trade_linkage_clusters");
    expect(calls[2]?.sql).toContain("LEFT JOIN pricing_market_trade_denominations");
    expect(calls[2]?.sql).toContain("CASE WHEN linkage.self_dealing THEN 'self-dealing'");
    expect(calls[2]?.sql).toContain("COALESCE(trade.order_created_at, EXCLUDED.order_created_at)");
    expect(calls[2]?.params).toEqual([
      "ord_1",
      "line_1",
      null,
      "seller_1",
      "buyer_1",
      "cat_1",
      "prod_1",
      "12.50",
      2,
      "listing",
      "2026-07-01T00:00:00.000Z",
    ]);
    expect(calls[3]?.sql).toContain("trade.order_created_at <= cutoff.placed_at");
    expect(calls[3]?.sql).toContain("FROM pricing_market_trade_payout_review_cutoffs");
    expect(calls[3]?.params).toEqual(["ord_1", ["seller_1", "buyer_1"]]);
  });

  it("maps every order sourceType to the tape's own sale-channel vocabulary", async () => {
    const cases: Array<[string, string]> = [
      ["cart-checkout", "listing"],
      ["buy-now", "buy-now"],
      ["offer-acceptance", "offer-accepted"],
    ];

    for (const [sourceType, expectedChannel] of cases) {
      const { calls, db } = createRecordingDb();
      const handlers = buildPricingMarketTradesProjectionHandlers(db);

      await handlers["ordering.order.created"]?.({
        type: "ordering.order.created",
        streamId: "ordering.order-ord_1",
        streamVersion: 1,
        data: {
          orderId: "ord_1",
          sourceType,
          buyerAccountId: "buyer_1",
          sellerAccountId: "seller_1",
          lines: [
            { lineId: "line_1", catalogItemId: "cat_1", productId: "prod_1", unitPriceAmount: "10.00", quantity: 1 },
          ],
        },
        timing: { recordedAt: "2026-07-01T00:00:00.000Z" },
      } as never);

      expect(calls[2]?.params?.[9]).toBe(expectedChannel);
    }
  });

  it("marks a trade sold when payment capture records the order ready for fulfillment", async () => {
    const { calls, db } = createRecordingDb();
    const handlers = buildPricingMarketTradesProjectionHandlers(db);

    await handlers["ordering.order.ready-for-fulfillment-recorded"]?.({
      type: "ordering.order.ready-for-fulfillment-recorded",
      streamId: "ordering.order-ord_1",
      streamVersion: 2,
      data: { orderId: "ord_1", readyForFulfillmentAt: "2026-07-02T00:00:00.000Z" },
      timing: { recordedAt: "2026-07-02T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("SET sold_at = $2");
    expect(calls[0]?.sql).toContain("WHERE order_id = $1");
    expect(calls[0]?.sql).toContain("AND sold_at IS NULL");
    expect(calls[0]?.params).toEqual(["ord_1", "2026-07-02T00:00:00.000Z"]);
  });

  it("excludes a trade with reason cancelled when the order is cancelled", async () => {
    const { calls, db } = createRecordingDb();
    const handlers = buildPricingMarketTradesProjectionHandlers(db);

    await handlers["ordering.order.cancelled"]?.({
      type: "ordering.order.cancelled",
      streamId: "ordering.order-ord_1",
      streamVersion: 2,
      data: { orderId: "ord_1", cancelledAt: "2026-07-02T00:00:00.000Z" },
      timing: { recordedAt: "2026-07-02T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("exclusion_reason = 'cancelled'");
    expect(calls[0]?.sql).toContain("excluded = false OR exclusion_reason = 'self-dealing'");
    expect(calls[0]?.sql).toContain("pricing_market_trade_rollup_rederive_queue");
    expect(calls[0]?.params).toEqual(["ord_1", "2026-07-02T00:00:00.000Z"]);
  });

  it("links a trade to its shipment via the order line id, not the shipment's own line id", async () => {
    const { calls, db } = createRecordingDb();
    const handlers = buildPricingMarketTradesProjectionHandlers(db);

    await handlers["fulfillment.shipment.created"]?.({
      type: "fulfillment.shipment.created",
      streamId: "fulfillment.shipment-ship_1",
      streamVersion: 1,
      data: {
        shipmentId: "ship_1",
        orderId: "ord_1",
        lines: [{ lineId: "shipline_1", orderLineId: "line_1" }],
        createdAt: "2026-07-03T00:00:00.000Z",
      },
      timing: { recordedAt: "2026-07-03T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("SET shipment_id = $3");
    expect(calls[0]?.params).toEqual(["ord_1", "line_1", "ship_1", "2026-07-03T00:00:00.000Z"]);
  });

  it("settles every trade under a shipment once delivered", async () => {
    const { calls, db } = createRecordingDb();
    const handlers = buildPricingMarketTradesProjectionHandlers(db);

    await handlers["fulfillment.shipment.delivered"]?.({
      type: "fulfillment.shipment.delivered",
      streamId: "fulfillment.shipment-ship_1",
      streamVersion: 2,
      data: { shipmentId: "ship_1", deliveredAt: "2026-07-04T00:00:00.000Z" },
      timing: { recordedAt: "2026-07-04T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("SET settled_at = $2");
    expect(calls[0]?.sql).toContain("WHERE shipment_id = $1");
    expect(calls[0]?.params).toEqual(["ship_1", "2026-07-04T00:00:00.000Z"]);
  });

  it("excludes every trade under a shipment with reason refunded once returned", async () => {
    const { calls, db } = createRecordingDb();
    const handlers = buildPricingMarketTradesProjectionHandlers(db);

    await handlers["fulfillment.shipment.returned"]?.({
      type: "fulfillment.shipment.returned",
      streamId: "fulfillment.shipment-ship_1",
      streamVersion: 3,
      data: { shipmentId: "ship_1", returnedAt: "2026-07-05T00:00:00.000Z" },
      timing: { recordedAt: "2026-07-05T00:00:00.000Z" },
    } as never);

    expect(calls[0]?.sql).toContain("exclusion_reason = 'refunded'");
    expect(calls[0]?.sql).toContain("excluded = false OR exclusion_reason = 'self-dealing'");
    expect(calls[0]?.sql).toContain("pricing_market_trade_rollup_rederive_queue");
    expect(calls[0]?.params).toEqual(["ship_1", "2026-07-05T00:00:00.000Z"]);
  });
});
