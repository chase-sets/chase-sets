import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as paymentsModule } from "../../../index";
import { getCapturedPaymentByOrderId, listPaymentIdsForOrderDeadline } from "./queries";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

type PaymentsTestPools = Readonly<Record<"payments", PgTransactionalPool>>;

describeDb("payment order lookup plan", () => {
  let pools: PaymentsTestPools;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["payments"], "payments_order_lookup");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    await seedCapturedPayments(pools.payments);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function explain() {
    const plans: unknown[] = [];
    const db = {
      query: async <TRow = unknown>(sql: string, params?: readonly unknown[]) => {
        const client = await pools.payments.connect();
        try {
          await client.query("SET enable_seqscan = off");
          const plan = await client.query<{ "QUERY PLAN": unknown }>(
            `EXPLAIN (FORMAT JSON, COSTS FALSE) ${sql}`,
            params,
          );
          plans.push(plan.rows[0]?.["QUERY PLAN"]);
          return await client.query<TRow>(sql, params);
        } finally {
          await client.query("RESET enable_seqscan").catch(() => undefined);
          client.release();
        }
      },
    };
    return { db, plans };
  }

  it("plans order-scoped captured payment lookup through payments_payment_orders_order_idx", async () => {
    const { db, plans } = explain();
    const payment = await getCapturedPaymentByOrderId(db, "ord_4242");

    expect(payment?.payment_id).toBe("pay_4242");
    expect(JSON.stringify(plans)).toContain("payments_payment_orders_order_idx");
  });

  it("plans the lookup of a buyer's ended creations through payments_creation_reservations_buyer_idx", async () => {
    const { db, plans } = explain();
    await listPaymentIdsForOrderDeadline(db, "ord_4242", "acc_2", true);

    expect(JSON.stringify(plans)).toContain("payments_creation_reservations_buyer_idx");
  });

  it("finds the buyer's linked Payments and active creation reservation for a deadline", async () => {
    await pools.payments.query(`
      INSERT INTO payments_payment_creation_reservations (
        payment_id, buyer_account_id, order_set_key, order_ids, status, created_at, updated_at
      ) VALUES
        ('pay_4242', 'acc_2', 'ord_4242', '["ord_4242"]', 'active', now(), now()),
        ('pay_unprojected', 'acc_2', 'ord_4242,ord_other', '["ord_4242","ord_other"]', 'active', now(), now()),
        ('pay_other_order', 'acc_2', 'ord_other', '["ord_other"]', 'active', now(), now()),
        ('pay_failed', 'acc_2', 'ord_4242', '["ord_4242"]', 'failed', now(), now())
    `);
    // A declined payment can still be paid at the processor. One whose creation was rejected cannot.
    await pools.payments.query(`
      UPDATE payments_payment_pages
      SET buyer_account_id = 'acc_2', status = CASE payment_id WHEN 'pay_4245' THEN 'cancelled' ELSE 'failed' END,
          failure_code = CASE payment_id
            WHEN 'pay_4243' THEN 'card_declined' WHEN 'pay_4244' THEN 'payment_creation_rejected' END
      WHERE payment_id IN ('pay_4243', 'pay_4244', 'pay_4245', 'pay_4246');
      INSERT INTO payments_payment_orders (payment_id, order_id)
      VALUES ('pay_4243', 'ord_4242'), ('pay_4244', 'ord_4242'), ('pay_4245', 'ord_4242'), ('pay_4246', 'ord_4242')
    `);

    expect((await listPaymentIdsForOrderDeadline(pools.payments, "ord_4242", "acc_2")).sort()).toEqual([
      "pay_4242",
      "pay_4243",
      "pay_4246",
      "pay_unprojected",
    ]);
    await expect(listPaymentIdsForOrderDeadline(pools.payments, "ord_4242", "acc_other")).resolves.toEqual([]);
    // Every payment ever started, whatever became of it.
    expect((await listPaymentIdsForOrderDeadline(pools.payments, "ord_4242", "acc_2", true)).sort()).toEqual([
      "pay_4242",
      "pay_4243",
      "pay_4244",
      "pay_4245",
      "pay_4246",
      "pay_failed",
      "pay_unprojected",
    ]);
  });
});

async function seedCapturedPayments(pool: PgTransactionalPool): Promise<void> {
  await pool.query(`
    INSERT INTO payments_payment_pages (
      payment_id,
      buyer_account_id,
      order_ids,
      amount,
      balance_credit_amount,
      processor_amount,
      marketplace_sales_fee_amount,
      marketplace_checkout_fee_amount,
      seller_net_amount,
      currency_code,
      processor_name,
      processor_payment_kind,
      processor_payment_reference,
      processor_status,
      status,
      created_at,
      updated_at,
      captured_at,
      last_stream_version
    )
    SELECT
      'pay_' || series.payment_number,
      'acc_' || (series.payment_number % 10),
      jsonb_build_array('ord_' || series.payment_number),
      10.00,
      0.00,
      10.00,
      0.00,
      0.00,
      10.00,
      'USD',
      'fake',
      'payment-intent',
      'pi_' || series.payment_number,
      'succeeded',
      'captured',
      TIMESTAMPTZ '2026-07-03 12:00:00+00' + (series.payment_number || ' seconds')::interval,
      TIMESTAMPTZ '2026-07-03 12:00:00+00' + (series.payment_number || ' seconds')::interval,
      TIMESTAMPTZ '2026-07-03 12:00:00+00' + (series.payment_number || ' seconds')::interval,
      1
    FROM generate_series(1, 20000) AS series(payment_number);

    INSERT INTO payments_payment_orders (payment_id, order_id)
    SELECT payment_id, payment_order_ids.order_id
    FROM payments_payment_pages
    CROSS JOIN LATERAL jsonb_array_elements_text(order_ids) AS payment_order_ids(order_id)
    ON CONFLICT (payment_id, order_id) DO NOTHING;

    ANALYZE payments_payment_pages;
    ANALYZE payments_payment_orders;
  `);
}
