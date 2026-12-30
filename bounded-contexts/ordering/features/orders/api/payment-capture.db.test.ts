import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineBoundedContextModule } from "@chase-sets/bounded-context-module";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMountedContextTestRuntime,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { contextManifest, module as orderingModule } from "../../../index";
import { getPurchase, listPendingPaymentOrdersPastDeadline } from "../read-model/queries";
import { context } from "./runtime-test-harness";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;
const sourceModule = defineBoundedContextModule({
  manifest: { contextName: "payments", apiBasePath: "/api/payments", streamPrefix: "payments." },
  schemaSql: "",
  createServices: () => ({}),
  buildApis: () => [],
});
const capturedAt = "2026-06-12T10:30:00.000Z";
const readyType = "ordering.order.ready-for-fulfillment-recorded";

describeDb("Ordering payment capture on Postgres", () => {
  let pools: Readonly<Record<"payments" | "ordering", PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["payments", "ordering"], "ordering_payment_capture");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase({ contextName: "payments", schemaSql: "" }, pools.payments);
    await bootstrapContextDatabase(orderingModule, pools.ordering);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  function captureRunner() {
    const sources = new Set(
      [...contextManifest.eventSubscriptions, ...contextManifest.eventReactions].map(
        (entry) => entry.sourceContextName,
      ),
    );
    sources.delete("ordering");
    const runtime = createMountedContextTestRuntime([
      ...[...sources].map((contextName) => ({
        contextName,
        module: sourceModule,
        pool: pools.payments,
        ports: {},
        mountRole: "source-only" as const,
      })),
      {
        contextName: "ordering",
        module: orderingModule,
        pool: pools.ordering,
        ports: { inventoryCleanupAuthority: { kind: "not-mounted" as const } },
      },
    ]);
    return runtime.subscriptionRunners.find((entry) => entry.projectionName === "ordering-payment-capture")!;
  }

  async function pendingPaymentOrder(orderId: string) {
    await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
      streamId: `ordering.order-${orderId}`,
      expectedVersion: "no_stream",
      context,
      events: [
        { eventType: "ordering.order.created", payload: { orderId, lines: [], reservationRequests: [] } },
        { eventType: "ordering.order.pending-payment-recorded", payload: { orderId, pendingPaymentAt: capturedAt } },
      ],
    });
  }

  async function capture(orderIds: readonly string[]) {
    const [captured] = await createPostgresEventStore({ pool: pools.payments }).appendToStream({
      streamId: "payments.payment-pay_1",
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventType: "payments.payment-captured",
          payload: {
            paymentId: "pay_1",
            orderIds: [...orderIds],
            buyerAccountId: "acc_buyer",
            amount: "42.00",
            currencyCode: "usd",
            processorName: "stripe",
            processorPaymentReference: "pi_1",
            processorStatus: "succeeded",
            capturedAt,
          },
        },
      ],
    });
    return captured!;
  }

  const recorded = async () =>
    (
      await pools.ordering.query<{ stream_id: string; stream_version: number }>(
        "SELECT stream_id, stream_version::int AS stream_version FROM event_store_events WHERE event_type = $1 ORDER BY global_position",
        [readyType],
      )
    ).rows;

  it.each([1, 2, 3])("marks every order of a payment for %i ready in one transaction", async (count) => {
    const orderIds = Array.from({ length: count }, (_, index) => `ord_${index + 1}`);
    for (const orderId of orderIds) await pendingPaymentOrder(orderId);
    const captured = await capture(orderIds);
    const runner = captureRunner();

    await runner.runOnce();

    expect(
      (await pools.ordering.query("SELECT stream_id, error_message FROM event_projection_poison_events")).rows,
    ).toEqual([]);
    expect(await recorded()).toEqual(
      orderIds.map((orderId) => ({ stream_id: `ordering.order-${orderId}`, stream_version: 3 })),
    );
    expect(await runner.refreshStatus()).toMatchObject({
      lastGlobalPosition: captured.globalPosition,
      blockedStreamCount: 0,
    });
    expect((await pools.ordering.query("SELECT order_ids FROM ordering_payment_capture_inputs")).rows).toEqual([
      { order_ids: orderIds },
    ]);
  });

  it("marks none ready when one order refuses, and all of them on a retry once it can be", async () => {
    await pendingPaymentOrder("ord_1");
    await pendingPaymentOrder("ord_3");
    const captured = await capture(["ord_1", "ord_2", "ord_3"]);
    const runner = captureRunner();

    await runner.runOnce();
    expect(await recorded()).toEqual([]);
    expect(
      (await pools.ordering.query("SELECT stream_id, error_message FROM event_projection_poison_events")).rows,
    ).toEqual([
      {
        stream_id: captured.streamId,
        error_message: "Failed to mark 1 of 3 captured order(s) ready for fulfillment.",
      },
    ]);

    await pendingPaymentOrder("ord_2");
    expect(await runner.retryBlockedStream(captured.streamId)).toMatchObject({ state: "resolved", appliedEvents: 1 });
    expect((await recorded()).map((row) => row.stream_id)).toEqual([
      "ordering.order-ord_1",
      "ordering.order-ord_2",
      "ordering.order-ord_3",
    ]);
  });

  it("marks the other orders ready when one was cancelled and has no page yet", async () => {
    for (const orderId of ["ord_1", "ord_2"]) await pendingPaymentOrder(orderId);
    await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
      streamId: "ordering.order-ord_1",
      expectedVersion: 2,
      context,
      events: [
        {
          eventType: "ordering.order.cancelled",
          payload: { orderId: "ord_1", cancelledAt: capturedAt, reason: "buyer-cancelled" },
        },
      ],
    });
    await capture(["ord_1", "ord_2"]);
    const runner = captureRunner();

    await runner.runOnce();

    expect((await recorded()).map((row) => row.stream_id)).toEqual(["ordering.order-ord_2"]);
    expect(await runner.refreshStatus()).toMatchObject({ blockedStreamCount: 0 });
  });

  describe("a payment that starts while its orders' pages are behind", () => {
    const startedAt = "2026-06-12T10:35:00.000Z";

    async function start(orderIds: readonly string[]) {
      const [started] = await createPostgresEventStore({ pool: pools.payments }).appendToStream({
        streamId: "payments.payment-pay_1",
        expectedVersion: "no_stream",
        context,
        events: [
          {
            eventType: "payments.payment-created",
            payload: {
              paymentId: "pay_1",
              orderIds: [...orderIds],
              paymentMethodCategory: "card",
              createdAt: startedAt,
            },
          },
        ],
      });
      return started!;
    }

    const page = (orderId: string, pendingPaymentAt: string | null, status = "pending-payment") =>
      pools.ordering.query(
        `INSERT INTO ordering_order_pages (
           order_id, source_type, buyer_account_id, seller_account_id, shipping_option, item_subtotal_amount,
           shipping_base_amount, shipping_discount_amount, shipping_charge_amount, total_amount,
           marketplace_sales_fee_amount, seller_net_amount, terms_resolved_at, status, pending_payment_at
         ) VALUES ($1, 'cart-checkout', 'acc_buyer', 'acc_seller', 'standard', 20, 0, 0, 0, 20, 1, 19, $2,
           $4, $3)`,
        [orderId, capturedAt, pendingPaymentAt, status],
      );

    const deadlines = async () =>
      (
        await pools.ordering.query<{ order_id: string; payment_id: string; at: Date; policy: string }>(
          `SELECT order_id, payment_id, payment_deadline_at AS at, payment_deadline_policy AS policy
           FROM ordering_payment_deadline_inputs ORDER BY order_id`,
        )
      ).rows.map((row) => ({ ...row, at: row.at.toISOString() }));

    it("records the payment for every order, whether its page is there, behind or missing", async () => {
      const orderIds = ["ord_behind", "ord_missing", "ord_there"];
      for (const orderId of orderIds) await pendingPaymentOrder(orderId);
      await page("ord_there", capturedAt);
      await page("ord_behind", null);
      await start(orderIds);
      const runner = captureRunner();

      await runner.runOnce();

      expect(await deadlines()).toEqual(
        orderIds.map((order_id) => ({
          order_id,
          payment_id: "pay_1",
          at: "2026-06-12T11:30:00.000Z",
          policy: "ordering-payment-deadline-card-v1",
        })),
      );
      expect(await runner.refreshStatus()).toMatchObject({ blockedStreamCount: 0 });
    });

    it.each([
      {
        ended: "cancelled",
        event: {
          eventType: "ordering.order.cancelled",
          payload: { cancelledAt: capturedAt, reason: "buyer-cancelled" },
        },
        status: "cancelled",
        reason: "already-cancelled",
      },
      {
        ended: "paid",
        event: { eventType: readyType, payload: { readyForFulfillmentAt: capturedAt } },
        status: "ready-for-fulfillment",
        reason: "fulfillment-pending",
      },
    ])("keeps the payment of an order that was $ended before, page or not, and does no more", async (order) => {
      const orderIds = ["ord_missing", "ord_there"];
      for (const orderId of orderIds) {
        await pendingPaymentOrder(orderId);
        await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
          streamId: `ordering.order-${orderId}`,
          expectedVersion: 2,
          context,
          events: [{ ...order.event, payload: { orderId, ...order.event.payload } }],
        });
      }
      await page("ord_there", capturedAt, order.status);
      const history = async () =>
        (await pools.ordering.query("SELECT stream_id, event_type FROM event_store_events ORDER BY global_position"))
          .rows;
      const before = await history();
      await start(orderIds);

      await captureRunner().runOnce();

      expect(await deadlines()).toEqual(
        orderIds.map((order_id) => ({
          order_id,
          payment_id: "pay_1",
          at: "2026-06-12T11:30:00.000Z",
          policy: "ordering-payment-deadline-card-v1",
        })),
      );
      // Once the page is there, the purchase shows its payment, and the passed deadline picks neither order.
      await page("ord_missing", capturedAt, order.status);
      for (const orderId of orderIds) {
        expect(await getPurchase(pools.ordering, orderId, "acc_buyer")).toMatchObject({
          status: order.status,
          payment_id: "pay_1",
          cancellation_unavailable_reason: order.reason,
        });
      }
      const later = { now: "2026-07-12T00:00:00.000Z" };
      expect((await listPendingPaymentOrdersPastDeadline(pools.ordering, later)).candidates).toEqual([]);
      expect(await history()).toEqual(before);
    });
    it("goes on at once when an order is not there or does not await a payment", async () => {
      await createPostgresEventStore({ pool: pools.ordering }).appendToStream({
        streamId: "ordering.order-ord_new",
        expectedVersion: "no_stream",
        context,
        events: [
          { eventType: "ordering.order.created", payload: { orderId: "ord_new", lines: [], reservationRequests: [] } },
        ],
      });
      const started = await start(["ord_new", "ord_unknown"]);
      const runner = captureRunner();

      await runner.runOnce();

      expect(await deadlines()).toEqual([]);
      expect(await runner.refreshStatus()).toMatchObject({
        lastGlobalPosition: started.globalPosition,
        blockedStreamCount: 0,
      });
    });
  });
});
