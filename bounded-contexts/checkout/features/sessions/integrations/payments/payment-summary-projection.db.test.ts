import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import { buildTransportEvent } from "@chase-sets/event-core/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as checkoutModule } from "../../../../index";
import { buildCheckoutPaymentSummaryProjectionHandlers } from "./payment-summary-projection";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Checkout payment summary DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

// The summary stores amount as text, so the refund status comparison must run on real Postgres:
// a text = numeric comparison has no operator and used to throw on every refund (#12899).
describeDb("Checkout payment summary refunds on Postgres", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["checkout"], "checkout_payment_summary");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).checkout;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ checkout: pool });
    await bootstrapContextDatabase(checkoutModule, pool);
  });
  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ checkout: pool });
  });

  function event(paymentId: string, type: string, streamVersion: number, data: Record<string, unknown>) {
    return buildTransportEvent(type, data, {
      id: `evt_${paymentId}_${streamVersion}`,
      streamId: `payments.payment-${paymentId}`,
      streamVersion,
      globalPosition: String(streamVersion),
      timing: {
        occurredAt: `2026-12-18T00:0${streamVersion}:00.000Z`,
        recordedAt: `2026-12-18T00:0${streamVersion}:00.000Z`,
      },
    });
  }

  async function created(paymentId: string, amount: string) {
    const handlers = buildCheckoutPaymentSummaryProjectionHandlers(pool);
    await handlers["payments.payment-created"]!(
      event(paymentId, "payments.payment-created", 1, {
        paymentId,
        buyerAccountId: "acc_buyer",
        orderIds: ["ord_1"],
        amount,
        currencyCode: "usd",
        processorClientSecret: null,
        createdAt: "2026-12-18T00:01:00.000Z",
      }),
    );
  }

  async function refunded(paymentId: string, streamVersion: number, amount: string, refundedAmount: string) {
    const handlers = buildCheckoutPaymentSummaryProjectionHandlers(pool);
    await handlers["payments.payment-refunded"]!(
      event(paymentId, "payments.payment-refunded", streamVersion, {
        paymentId,
        amount,
        refundedAmount,
        refundedAt: `2026-12-18T00:0${streamVersion}:00.000Z`,
      }),
    );
  }

  async function summary(paymentId: string) {
    const result = await pool.query<{ amount: string; status: string; last_stream_version: number }>(
      `SELECT amount, status, last_stream_version FROM checkout_payment_summary_pages WHERE payment_id = $1`,
      [paymentId],
    );
    return result.rows[0];
  }

  it("marks a partial refund, then a cumulative full refund, without quarantining the payment", async () => {
    await created("pay_1", "27.29");

    await refunded("pay_1", 2, "4.00", "4.00");
    expect(await summary("pay_1")).toEqual({ amount: "27.29", status: "partially-refunded", last_stream_version: 2 });

    await refunded("pay_1", 3, "23.29", "27.29");
    expect(await summary("pay_1")).toEqual({ amount: "27.29", status: "refunded", last_stream_version: 3 });
  });

  it("treats equal amounts written with different scales as a full refund", async () => {
    await created("pay_2", "27.3");

    await refunded("pay_2", 2, "27.30", "27.30");
    expect(await summary("pay_2")).toMatchObject({ status: "refunded", last_stream_version: 2 });
  });

  it("ignores a stale refund replay after a later fact", async () => {
    await created("pay_3", "10.00");
    await refunded("pay_3", 3, "10.00", "10.00");

    await refunded("pay_3", 2, "2.00", "2.00");
    expect(await summary("pay_3")).toMatchObject({ status: "refunded", last_stream_version: 3 });
  });
});
