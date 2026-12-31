import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { module as orderingModule } from "../../../index";
import { context, createCheckpointStore, createOrderingOrderRuntimeForTest } from "../api/runtime-test-harness";
import { buildOrderingPaymentDisputeProjectionHandlers } from "../integrations/payment-disputes/payment-dispute-projection";
import { readPaidSales } from "./paid-sales";
import {
  getPendingPaymentOrderPastDeadline,
  getPurchase,
  getSale,
  listAcceptedOfferOrders,
  listOrdersHeldAfterLostDispute,
  listOrdersPastPaymentDeadline,
  listPendingPaymentOrdersPastDeadline,
  listPurchases,
  listSales,
} from "./queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["ordering"] as const;

async function insertOrderPage(
  db: PgTransactionalPool,
  params: Readonly<{ orderId: string; buyerAccountId: string; sellerAccountId: string }>,
) {
  await db.query(
    `INSERT INTO ordering_order_pages (
       order_id,
       source_type,
       buyer_account_id,
       seller_account_id,
       shipping_option,
       item_subtotal_amount,
       shipping_base_amount,
       shipping_discount_amount,
       shipping_charge_amount,
       total_amount,
       marketplace_sales_fee_amount,
       seller_net_amount,
       seller_payout_amount,
       terms_resolved_at,
       status
     ) VALUES ($1, 'cart-checkout', $2, $3, 'standard', '20.00', '4.99', '0.00', '4.99', '24.99', '2.00', '18.00', '22.99', now(), 'pending-payment')`,
    [params.orderId, params.buyerAccountId, params.sellerAccountId],
  );
}

async function insertOrderLine(
  db: PgTransactionalPool,
  params: Readonly<{ orderId: string; lineId: string; lineIndex: number; itemTitle: string }>,
) {
  await db.query(
    `INSERT INTO ordering_order_line_pages (
       order_id,
       line_id,
       line_index,
       listing_id,
       inventory_item_id,
       catalog_catalog_item_id,
       product_id,
       item_title,
       unit_price_amount,
       quantity,
       line_total_amount,
       marketplace_sales_fee_unit_amount,
       marketplace_sales_fee_total_amount,
       seller_net_unit_amount,
       seller_net_total_amount
     ) VALUES ($1, $2, $3, 'lst_1', 'inv_1', 'cat_1', 'cat_1::', $4, '10.00', 1, '10.00', '1.00', '1.00', '9.00', '9.00')`,
    [params.orderId, params.lineId, params.lineIndex, params.itemTitle],
  );
}

describeDb("ordering order read-model queries against live Postgres", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "ordering_order_queries");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.ordering.query(orderingModule.schemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it("marks received captures and pages past tied effective deadlines", async () => {
    const db = pools.ordering;
    const capturedOrderIds = ["ord_captured_0", "ord_captured_1"];
    for (const orderId of [...capturedOrderIds, "ord_unpaid_1", "ord_unpaid_2", "ord_unpaid_3"]) {
      await insertOrderPage(db, { orderId, buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" });
    }
    await db.query(`UPDATE ordering_order_pages SET payment_deadline_at = '2026-03-31T01:00:00.000001Z'`);
    await db.query(
      `INSERT INTO ordering_payment_capture_inputs (
         payment_id, buyer_account_id, order_ids, amount, currency_code, processor_name,
         processor_payment_reference, processor_status, captured_at, updated_at
       ) VALUES
         ('pay_captured', 'acc_buyer', to_jsonb($1::text[]), '24.99', 'USD', 'stripe', 'pi_captured', 'succeeded', now(), now()),
         ('pay_wrong_buyer', 'acc_other', '["ord_unpaid_1"]', '24.99', 'USD', 'stripe', 'pi_other', 'succeeded', now(), now())`,
      [capturedOrderIds],
    );
    await db.query(
      `INSERT INTO ordering_payment_deadline_inputs (order_id, payment_id, payment_deadline_at, payment_deadline_policy, updated_at)
       VALUES ('ord_unpaid_3', 'pay_pending', '2026-03-31T01:30:00.000Z', 'test', now())`,
    );

    const now = "2026-03-31T02:00:00.000Z";
    const first = await listPendingPaymentOrdersPastDeadline(db, { now, limit: 3 });
    expect(first.candidates.map(({ order_id, capture_received }) => [order_id, capture_received])).toEqual([
      ["ord_captured_0", true],
      ["ord_captured_1", true],
      // Another buyer's capture does not count.
      ["ord_unpaid_1", false],
    ]);
    expect(first.nextCursor).not.toBeNull();

    const rest = await listPendingPaymentOrdersPastDeadline(db, { now, limit: 2, after: first.nextCursor });
    expect(rest.candidates.map(({ order_id, payment_id }) => [order_id, payment_id])).toEqual([
      ["ord_unpaid_2", null],
      ["ord_unpaid_3", "pay_pending"],
    ]);
    expect(rest.nextCursor).toBeNull();

    await expect(getPendingPaymentOrderPastDeadline(db, { now, orderId: "ord_unpaid_3" })).resolves.toMatchObject({
      order_id: "ord_unpaid_3",
      buyer_account_id: "acc_buyer",
      payment_id: "pay_pending",
      capture_received: false,
    });
    await expect(getPendingPaymentOrderPastDeadline(db, { now, orderId: "ord_captured_0" })).resolves.toMatchObject({
      capture_received: true,
    });
    // Not due yet, and no longer pending payment.
    await expect(
      getPendingPaymentOrderPastDeadline(db, { now: "2026-03-31T01:29:59.999Z", orderId: "ord_unpaid_3" }),
    ).resolves.toBeNull();
    await db.query(`UPDATE ordering_order_pages SET status = 'ready-for-fulfillment' WHERE order_id = 'ord_unpaid_1'`);
    await expect(getPendingPaymentOrderPastDeadline(db, { now, orderId: "ord_unpaid_1" })).resolves.toBeNull();
  });

  describe("a payment dispute", () => {
    const at = (day: number) => `2026-12-${String(day).padStart(2, "0")}T00:00:00.000Z`;
    const [created, updated, won, lost] = (["created", "updated", "won", "lost"] as const).map(
      (disputeLifecycleState) =>
        (day: number, providerDisputeId = "du_1") => ({
          disputeLifecycleState,
          disputedAt: at(day),
          providerDisputeId,
        }),
    ) as [Report, Report, Report, Report];
    type Report = (day: number, providerDisputeId?: string) => object;
    const asked = (day: number, providerDisputeId?: string) => ({
      ...created(day, providerDisputeId),
      disputeMessage: "warning_needs_response",
    });

    async function project(...reports: readonly object[]) {
      const handlers = buildOrderingPaymentDisputeProjectionHandlers(pools.ordering);
      for (const report of reports) {
        await handlers["payments.payment-disputed"]!({
          type: "payments.payment-disputed",
          data: { paymentId: "pay_1", orderIds: ["ord_1", "ord_2"], ...report },
        } as never);
      }
    }

    beforeEach(async () => {
      for (const orderId of ["ord_1", "ord_2", "ord_other"])
        await insertOrderPage(pools.ordering, { orderId, buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" });
    });

    const shown = (row: object | null) => {
      const order = row as Record<string, Date | string | null>;
      const day = (value: Date | string | null | undefined) => (value ? new Date(value).getUTCDate() : null);
      return [order.payment_dispute_state, day(order.payment_dispute_opened_at), day(order.payment_dispute_ended_at)];
    };

    it.each([
      ["nothing was reported", [], [null, null, null]],
      ["it is open", [created(1)], ["open", 1, null]],
      ["it moves on", [created(1), updated(3)], ["open", 1, null]],
      ["it is won", [created(1), won(9)], ["won", 1, 9]],
      ["it is lost", [created(1), lost(9)], ["lost", 1, 9]],
      ["an older report comes after the end", [won(9), created(1), updated(3)], ["won", 1, 9]],
      ["the end is reported twice", [created(1), won(9), won(11)], ["won", 1, 9]],
      ["a report has the time of the end", [created(1), won(9), updated(9)], ["won", 1, 9]],
      ["it opens again", [created(1), won(9), updated(12)], ["open", 1, null]],
      ["the bank only asks", [asked(1)], ["inquiry", 1, null]],
      ["the bank asks and closes it", [asked(1), { ...won(5), disputeMessage: "warning_closed" }], ["won", 1, 5]],
      ["an inquiry becomes a dispute", [asked(1), created(4)], ["open", 1, null]],
      ["an inquiry is reported after its dispute", [created(4), asked(1)], ["open", 1, null]],
      ["an inquiry has the time of its dispute", [created(4), asked(4)], ["open", 4, null]],
      ["one was won and the bank asks again", [won(3), asked(6, "du_2")], ["inquiry", 3, null]],
      ["one was lost and the bank asks again", [lost(3), asked(6, "du_2")], ["lost", 3, 3]],
      ["one of two is still open", [created(1), lost(9), created(10, "du_2")], ["open", 1, null]],
      ["one of two was lost", [created(1), lost(9), created(10, "du_2"), won(20, "du_2")], ["lost", 1, 20]],
      [
        "an old report has no state of its own",
        [{ disputedAt: at(1) }, { disputedAt: at(5), disputeMessage: "warning_closed" }],
        ["won", 1, 5],
      ],
    ])("shows both sides when %s", async (_name, reports, expected) => {
      const db = pools.ordering;
      await project(...reports);
      const again = async () => {
        expect(shown(await getSale(db, "ord_1", "acc_seller"))).toEqual(expected);
        expect(shown(await getPurchase(db, "ord_2", "acc_buyer"))).toEqual(expected);
      };
      await again();
      // A replay changes nothing.
      await project(...reports);
      await again();
      expect(shown(await getSale(db, "ord_other", "acc_seller"))).toEqual([null, null, null]);
      const sales = await listSales(db, { sellerAccountId: "acc_seller" });
      expect(sales.total).toBe(3);
      expect(Object.fromEntries(sales.items.map((item) => [item.order_id, shown(item)[0]]))).toEqual({
        ord_1: expected[0],
        ord_2: expected[0],
        ord_other: null,
      });
    });
  });

  it("does not cancel an order while a payment retried after its own deadline has time to finish", async () => {
    const db = pools.ordering;
    await insertOrderPage(db, { orderId: "ord_retry", buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" });
    await db.query(`UPDATE ordering_order_pages SET pending_payment_at = '2026-03-31T00:00:00.000Z'`);
    const services = createOrderingOrderRuntimeForTest({
      db,
      eventStore: createInMemoryEventStore().eventStore,
      checkpointStore: createCheckpointStore(),
      shippingQuotePolicy: {
        quote: () => ({ shippingOption: "standard", baseAmount: "4.99", discountAmount: "0.00", chargeAmount: "4.99" }),
      },
    });
    const started = (paymentId: string, paymentStartedAt: string) =>
      services.recordPaymentDeadlineStarted({
        paymentId,
        orderIds: ["ord_retry"],
        paymentMethodCategory: "card",
        paymentStartedAt,
      });
    const sweptPayments = async (now: string) => {
      const payments: (string | undefined)[] = [];
      await services.sweepBreachedPaymentDeadlines(
        {
          now,
          reconcilePayment: async ({ paymentId }) => {
            payments.push(paymentId);
            return "payment-open";
          },
        },
        context,
      );
      return payments;
    };

    await started("pay_1", "2026-03-31T00:10:00.000Z");
    await services.recordTerminalPaymentFailureDeadline({
      paymentId: "pay_1",
      orderIds: ["ord_retry"],
      failedAt: "2026-03-31T00:58:00.000Z",
    });
    await started("pay_2", "2026-03-31T01:01:00.000Z");

    expect(await sweptPayments("2026-03-31T01:10:59.999Z")).toEqual([]);
    expect(await sweptPayments("2026-03-31T01:11:00.000Z")).toEqual(["pay_2"]);
  });

  it("lists the unpaid orders still held past their effective deadline for operators, oldest first", async () => {
    const db = pools.ordering;
    for (const orderId of ["ord_a", "ord_b", "ord_c", "ord_recent", "ord_paid"]) {
      await insertOrderPage(db, { orderId, buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" });
    }
    await db.query(
      `UPDATE ordering_order_pages
       SET payment_deadline_at = '2026-03-31T01:00:00.000Z', display_reference = 'ORD-' || order_id`,
    );
    await db.query(`UPDATE ordering_order_pages SET status = 'ready-for-fulfillment' WHERE order_id = 'ord_paid'`);
    await db.query(
      `INSERT INTO ordering_payment_deadline_inputs (order_id, payment_id, payment_deadline_at, payment_deadline_policy, updated_at)
       VALUES ('ord_a', 'pay_a', '2026-03-31T01:30:00.000Z', 'test', now()),
              ('ord_recent', 'pay_recent', '2026-03-31T01:45:00.001Z', 'test', now())`,
    );
    // A capture Ordering has not applied yet still holds the order, so operators see it too.
    await db.query(
      `INSERT INTO ordering_payment_capture_inputs (
         payment_id, buyer_account_id, order_ids, amount, currency_code, processor_name,
         processor_payment_reference, processor_status, captured_at, updated_at
       ) VALUES ('pay_b', 'acc_buyer', '["ord_b"]', '24.99', 'USD', 'stripe', 'pi_b', 'succeeded', now(), now())`,
    );

    const params = { deadlineBefore: "2026-03-31T01:45:00.000Z", limit: 3 };
    const all = await listOrdersPastPaymentDeadline(db, params);
    expect(all.items).toEqual([
      { order_id: "ord_b", display_reference: "ORD-ord_b", payment_deadline_at: "2026-03-31T01:00:00.000Z" },
      { order_id: "ord_c", display_reference: "ORD-ord_c", payment_deadline_at: "2026-03-31T01:00:00.000Z" },
      { order_id: "ord_a", display_reference: "ORD-ord_a", payment_deadline_at: "2026-03-31T01:30:00.000Z" },
    ]);
    expect(all.total).toBe(3);
    await expect(listOrdersPastPaymentDeadline(db, { ...params, limit: 2 })).resolves.toMatchObject({
      items: [{ order_id: "ord_b" }, { order_id: "ord_c" }],
      total: "unknown",
    });
  });

  it("lists the unshipped orders whose payment was lost in a dispute for operators, oldest outcome first", async () => {
    const db = pools.ordering;
    const orders = ["ord_packed", "ord_new", "ord_shipped", "ord_open", "ord_won", "ord_cancelled", "ord_recent"];
    for (const orderId of orders) {
      await insertOrderPage(db, { orderId, buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" });
    }
    await db.query(
      `UPDATE ordering_order_pages SET display_reference = 'ORD-' || order_id,
         status = CASE order_id WHEN 'ord_cancelled' THEN 'cancelled' ELSE 'ready-for-fulfillment' END`,
    );
    await db.query(
      `INSERT INTO ordering_fulfillment_cancellation_inputs (
         order_id, shipment_id, shipment_status, package_status, created_at, updated_at
       ) VALUES ('ord_packed', 'shp_1', 'label-attached', 'ready', now(), now()),
                ('ord_shipped', 'shp_2', 'dispatched', 'ready', now(), now())`,
    );
    await db.query(
      `INSERT INTO ordering_order_payment_disputes (
         order_id, provider_dispute_id, payment_id, state, opened_at, reported_at, ended_at
       )
       SELECT order_id, 'dp_1', 'pay_' || order_id, CASE order_id WHEN 'ord_won' THEN 'won' ELSE 'lost' END,
         '2026-03-01T00:00:00Z'::timestamptz, '2026-03-31T00:00:00Z'::timestamptz,
         CASE order_id WHEN 'ord_new' THEN '2026-03-30T00:00:00Z' WHEN 'ord_recent' THEN '2026-03-31T01:00:00.001Z'
           ELSE '2026-03-31T01:00:00Z' END::timestamptz
       FROM ordering_order_pages`,
    );
    await db.query(
      `INSERT INTO ordering_order_payment_disputes (order_id, provider_dispute_id, payment_id, state, opened_at, reported_at)
       VALUES ('ord_open', 'dp_2', 'pay_ord_open', 'open', now(), now())`,
    );

    const params = { lostBefore: "2026-03-31T01:00:00.000Z", limit: 2 };
    await expect(listOrdersHeldAfterLostDispute(db, params)).resolves.toEqual({
      items: [
        { order_id: "ord_new", display_reference: "ORD-ord_new", dispute_lost_at: "2026-03-30T00:00:00.000Z" },
        { order_id: "ord_packed", display_reference: "ORD-ord_packed", dispute_lost_at: "2026-03-31T01:00:00.000Z" },
      ],
      total: 2,
    });
    await expect(listOrdersHeldAfterLostDispute(db, { ...params, limit: 1 })).resolves.toMatchObject({
      items: [{ order_id: "ord_new" }],
      total: "unknown",
    });
  });

  it("reads a seller's paid orders with the total their fees and payout add up to, newest first", async () => {
    const db = pools.ordering;
    for (const orderId of ["ord_1", "ord_2", "ord_old", "ord_unpaid", "ord_cancelled"]) {
      await insertOrderPage(db, { orderId, buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" });
      await insertOrderLine(db, { orderId, lineId: `${orderId}_1`, lineIndex: 0, itemTitle: "Charizard" });
    }
    await insertOrderLine(db, { orderId: "ord_1", lineId: "ord_1_2", lineIndex: 1, itemTitle: "Blastoise" });
    await insertOrderPage(db, { orderId: "ord_other", buyerAccountId: "acc_buyer", sellerAccountId: "acc_other" });
    await db.query(
      `UPDATE ordering_order_pages
       SET ready_for_fulfillment_at = now() - CASE order_id WHEN 'ord_1' THEN interval '2 days'
             WHEN 'ord_old' THEN interval '31 days' ELSE interval '1 day' END,
           status = CASE order_id WHEN 'ord_unpaid' THEN 'pending-payment' WHEN 'ord_cancelled' THEN 'cancelled'
             ELSE 'ready-for-fulfillment' END,
           protection_allowance_amount = '0.20', seller_payout_amount = '22.79', sales_tax_amount = '1.65'`,
    );
    await db.query(`UPDATE ordering_order_pages SET display_reference = 'ORD-1' WHERE order_id = 'ord_1'`);

    const sales = await readPaidSales(db, { sellerAccountId: "acc_seller", days: 30, limit: 10 });
    expect(sales).toMatchObject([
      { orderId: "ord_2", orderNumber: "ord_2", quantity: 1, gross: 2499, fees: 220 },
      { orderId: "ord_1", orderNumber: "ORD-1", quantity: 2, gross: 2499, fees: 220 },
    ]);
    expect(Date.parse(sales[0]!.paidAt)).toBeGreaterThan(Date.parse(sales[1]!.paidAt));
    expect(await readPaidSales(db, { sellerAccountId: "acc_seller", days: 30, limit: 1 })).toHaveLength(1);
  });

  it("orders item_titles by line_index for a multi-line purchase", async () => {
    await insertOrderPage(pools.ordering, {
      orderId: "ord_1",
      buyerAccountId: "acc_buyer",
      sellerAccountId: "acc_seller",
    });
    // Insert out of line-index order to prove the aggregate respects line_index, not insertion order.
    await insertOrderLine(pools.ordering, { orderId: "ord_1", lineId: "line_2", lineIndex: 1, itemTitle: "Blastoise" });
    await insertOrderLine(pools.ordering, { orderId: "ord_1", lineId: "line_1", lineIndex: 0, itemTitle: "Charizard" });

    const purchases = await listPurchases(pools.ordering, { buyerAccountId: "acc_buyer" });

    expect(purchases.items).toHaveLength(1);
    expect(purchases.items[0]?.item_titles).toEqual(["Charizard", "Blastoise"]);
    expect(purchases.items[0]?.total_quantity).toBe(2);

    const detail = await getPurchase(pools.ordering, "ord_1", "acc_buyer");
    expect(detail?.item_titles).toEqual(["Charizard", "Blastoise"]);
  });

  it("answers a purchase without the seller's fees, earnings, stock holds or ship-from address", async () => {
    const db = pools.ordering;
    await insertOrderPage(db, { orderId: "ord_1", buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" });
    await insertOrderLine(db, { orderId: "ord_1", lineId: "line_1", lineIndex: 0, itemTitle: "Charizard" });
    await db.query(
      `UPDATE ordering_order_pages
       SET shipping_origin_snapshot = '{"name":"Seller","line1":"2 Main St"}'::jsonb, terms_schedule_id = 'cts_1'`,
    );
    await db.query(
      `INSERT INTO ordering_order_hold_pages (hold_id, order_id, seller_account_id, inventory_item_id, quantity, status)
       VALUES ('hld_1', 'ord_1', 'acc_seller', 'inv_1', 1, 'active')`,
    );
    await db.query(
      `INSERT INTO ordering_order_support_money_pages (
         support_request_id, order_id, buyer_account_id, seller_account_id, flow_type, status, resolution_type,
         refund_amount, active_hold, opened_at, resolved_at
       ) VALUES ('sup_1', 'ord_1', 'acc_buyer', 'acc_seller', 'item-not-as-described', 'resolved', 'partial-refund',
                 '5.00', TRUE, now(), now())`,
    );

    const purchase = await getPurchase(db, "ord_1", "acc_buyer");
    const listed = (await listPurchases(db, { buyerAccountId: "acc_buyer" })).items[0];

    // Every field a buyer is answered. A new column reaches buyers only once it is added here.
    const listedFields = [
      "buyer_account_id",
      "buyer_display_name",
      "cancellation_reason",
      "cancellation_unavailable_reason",
      "cancelled_at",
      "created_at",
      "display_reference",
      "item_subtotal_amount",
      "item_titles",
      "line_count",
      "order_id",
      "payment_deadline_at",
      "payment_deadline_policy",
      "payment_dispute_ended_at",
      "payment_dispute_opened_at",
      "payment_dispute_state",
      "pending_payment_at",
      "protection_amount",
      "protection_overage_amount",
      "ready_for_fulfillment_at",
      "sales_tax_amount",
      "self_service_cancellation_available",
      "seller_account_id",
      "seller_display_name",
      "shipping_base_amount",
      "shipping_charge_amount",
      "shipping_destination_snapshot",
      "shipping_discount_amount",
      "shipping_option",
      "shipping_overage_amount",
      "source_reference_id",
      "source_type",
      "status",
      "tax_jurisdiction_country",
      "tax_jurisdiction_state",
      "tax_provider_name",
      "tax_provider_quote_reference",
      "tax_quoted_at",
      "tax_rate_bps",
      "taxable_amount",
      "total_amount",
      "total_quantity",
      "updated_at",
    ];
    expect(Object.keys(listed ?? {}).sort()).toEqual(listedFields);
    expect(Object.keys(purchase ?? {}).sort()).toEqual(
      [...listedFields, "lines", "money_timeline", "payment_id"].sort(),
    );
    expect(Object.keys(purchase?.lines[0] ?? {}).sort()).toEqual([
      "card_variant",
      "catalog_catalog_item_id",
      "item_subtitle",
      "item_title",
      "line_id",
      "line_total_amount",
      "listing_evidence_gallery",
      "listing_id",
      "product_id",
      "product_summary",
      "quantity",
      "selected_options",
      "unit_price_amount",
    ]);
    expect(Object.keys(purchase?.money_timeline.support_cases[0] ?? {}).sort()).toEqual([
      "opened_at",
      "refund_amount",
      "resolution_type",
      "resolved_at",
      "status",
      "support_request_id",
    ]);

    // The seller still reads all of it.
    await expect(getSale(db, "ord_1", "acc_seller")).resolves.toMatchObject({
      marketplace_sales_fee_amount: "2.00",
      seller_net_amount: "18.00",
      seller_payout_amount: "22.99",
      terms_schedule_id: "cts_1",
      shipping_origin_snapshot: { line1: "2 Main St" },
      inventory_holds: [{ hold_id: "hld_1" }],
      lines: [
        { inventory_item_id: "inv_1", marketplace_sales_fee_total_amount: "1.00", seller_net_total_amount: "9.00" },
      ],
      money_timeline: { support_cases: [{ support_request_id: "sup_1", active_hold: true, released_at: null }] },
    });
  });

  it("returns an empty item_titles array for an order with no lines yet", async () => {
    await insertOrderPage(pools.ordering, {
      orderId: "ord_2",
      buyerAccountId: "acc_buyer",
      sellerAccountId: "acc_seller",
    });

    const purchases = await listPurchases(pools.ordering, { buyerAccountId: "acc_buyer" });

    expect(purchases.items[0]?.item_titles).toEqual([]);
  });

  it("withholds self-service cancel while a recorded payment has no terminal failure", async () => {
    for (const orderId of ["ord_unpaid", "ord_paying", "ord_failed"]) {
      await insertOrderPage(pools.ordering, { orderId, buyerAccountId: "acc_buyer", sellerAccountId: "acc_seller" });
    }
    await pools.ordering.query(
      `INSERT INTO ordering_payment_deadline_inputs (
         order_id, payment_id, payment_method_category, payment_deadline_at, payment_deadline_policy,
         terminal_failure_at, failure_code, updated_at
       ) VALUES
         ('ord_paying', 'pay_open', 'card', now() + interval '1 hour', 'card-standard', NULL, NULL, now()),
         ('ord_failed', 'pay_failed', NULL, now() + interval '10 minutes', 'terminal-failure', now(), 'card_declined', now())`,
    );

    const phases = Object.fromEntries(
      await Promise.all(
        ["ord_unpaid", "ord_paying", "ord_failed"].map(async (orderId) => {
          const purchase = await getPurchase(pools.ordering, orderId, "acc_buyer");
          return [
            orderId,
            [
              purchase?.self_service_cancellation_available,
              purchase?.cancellation_unavailable_reason,
              purchase?.payment_id,
            ],
          ] as const;
        }),
      ),
    );

    expect(phases).toEqual({
      ord_unpaid: [true, null, null],
      ord_paying: [false, "payment-unresolved", "pay_open"],
      ord_failed: [true, null, "pay_failed"],
    });
    const listed = await listPurchases(pools.ordering, { buyerAccountId: "acc_buyer" });
    expect(listed.items.find((item) => item.order_id === "ord_paying")?.cancellation_unavailable_reason).toBe(
      "payment-unresolved",
    );
  });

  it("names the one order each of the buyer's accepted offers became", async () => {
    const db = pools.ordering;
    const accept = (offerId: string, listingId: string, batchId: string | null = null, buyerAccountId = "acc_buyer") =>
      db.query(
        `INSERT INTO ordering_offer_acceptance_inputs (
           offer_id, buyer_account_id, seller_account_id, listing_id, inventory_item_id, listing_version,
           catalog_catalog_item_id, product_id, item_title, price_amount, marketplace_sales_fee_unit_amount,
           seller_net_unit_amount, terms_resolved_at, fee_quote_fingerprint, listing_evidence_policy_hash,
           listing_evidence_snapshot, quantity_requested, acceptance_batch_id, accepted_at, updated_at
         ) VALUES ($1, $2, 'acc_seller', $3, 'inv_1', 1, 'cat_1', 'cat_1::', 'Charizard', '10.00', '1.00', '9.00',
           now(), 'fee_1', 'policy_1', '{}'::jsonb, 1, $4, now(), now())`,
        [offerId, buyerAccountId, listingId, batchId],
      );
    const order = async (
      orderId: string,
      sourceReferenceId: string,
      listingId: string,
      buyerAccountId = "acc_buyer",
    ) => {
      await insertOrderPage(db, { orderId, buyerAccountId, sellerAccountId: "acc_seller" });
      await db.query(
        `UPDATE ordering_order_pages
         SET source_type = 'offer-acceptance', source_reference_id = $2
         WHERE order_id = $1`,
        [orderId, sourceReferenceId],
      );
      await insertOrderLine(db, { orderId, lineId: `line_${orderId}`, lineIndex: 0, itemTitle: "Charizard" });
      await db.query(`UPDATE ordering_order_line_pages SET listing_id = $2 WHERE order_id = $1`, [orderId, listingId]);
    };

    await accept("off_single", "lst_single");
    await order("ord_single", "off_single", "lst_single");
    await accept("off_batch_a", "lst_a", "bat_1");
    await accept("off_batch_b", "lst_b", "bat_1");
    await accept("off_batch_other", "lst_a", "bat_1", "acc_other");
    await order("ord_batch_a", "bat_1", "lst_a");
    await order("ord_batch_b", "bat_1", "lst_b");
    await order("ord_batch_other", "bat_1", "lst_a", "acc_other");
    await accept("off_waiting", "lst_waiting");
    await accept("off_unclear", "lst_unclear", "bat_2");
    await order("ord_unclear_1", "bat_2", "lst_unclear");
    await order("ord_unclear_2", "bat_2", "lst_unclear");

    const offerIds = [
      "off_single",
      "off_batch_a",
      "off_batch_b",
      "off_batch_other",
      "off_waiting",
      "off_unclear",
      "off_missing",
    ];
    await expect(listAcceptedOfferOrders(db, { buyerAccountId: "acc_buyer", offerIds })).resolves.toEqual([
      { offer_id: "off_batch_a", order_id: "ord_batch_a" },
      { offer_id: "off_batch_b", order_id: "ord_batch_b" },
      { offer_id: "off_single", order_id: "ord_single" },
    ]);
    await expect(listAcceptedOfferOrders(db, { buyerAccountId: "acc_other", offerIds })).resolves.toEqual([
      { offer_id: "off_batch_other", order_id: "ord_batch_other" },
    ]);
  });

  it("also surfaces item_titles on the seller-facing sale read model", async () => {
    await insertOrderPage(pools.ordering, {
      orderId: "ord_3",
      buyerAccountId: "acc_buyer",
      sellerAccountId: "acc_seller",
    });
    await insertOrderLine(pools.ordering, { orderId: "ord_3", lineId: "line_1", lineIndex: 0, itemTitle: "Charizard" });

    const sales = await listSales(pools.ordering, { sellerAccountId: "acc_seller" });
    expect(sales.items[0]?.item_titles).toEqual(["Charizard"]);

    const detail = await getSale(pools.ordering, "ord_3", "acc_seller");
    expect(detail?.item_titles).toEqual(["Charizard"]);
  });
});
