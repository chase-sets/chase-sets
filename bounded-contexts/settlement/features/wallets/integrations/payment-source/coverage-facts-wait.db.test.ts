import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
  createSubscriptionRunner,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { module as paymentsModule } from "@chase-sets/payments";
import { module as settlementModule } from "../../../../index";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl) throw new Error("TEST_DATABASE_URL is required for coverage fact wait database tests.");

const contextNames = ["payments", "settlement"] as const;
const context = {
  tenantId: "tnt_wait" as never,
  audit: { performedByUserId: "usr_wait" as never, forAccountId: "acc_buyer" as never },
};

describe("settlement coverage fact waits through the subscription", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl, contextNames, "coverage_facts_wait");
    await ensureMultiContextTestDatabases(databaseBaseUrl, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    await bootstrapContextDatabase(settlementModule, pools.settlement);
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function paymentRunner() {
    const services = settlementModule.createServices(createProjectionAwarePool(pools.settlement), {});
    const subscription = settlementModule.buildSubscriptions!(services).find(
      (candidate) => candidate.projectionName === "settlement-payment-input-projection",
    );
    if (!subscription) throw new Error("Settlement payment-input subscription is missing.");
    return createSubscriptionRunner("settlement", pools.settlement, pools.payments, subscription);
  }

  async function appendPayment(paymentId: string, refundId: string | null, amount: string, recordedAt: string) {
    const store = createPostgresEventStore({ pool: pools.payments });
    return store.appendToStream({
      streamId: `payments.payment-${paymentId}`,
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventId: `evt_created_${paymentId}` as never,
          eventType: "payments.payment-created",
          occurredAt: recordedAt as never,
          payload: {
            paymentId,
            buyerAccountId: "acc_buyer",
            orderIds: [],
            sellerPayouts: [],
            amount,
            balanceCreditAmount: "0.00",
            processorAmount: amount,
            marketplaceSalesFeeAmount: "0.00",
            currencyCode: "usd",
            processorName: "stripe",
            processorPaymentReference: `pi_${paymentId}`,
            processorStatus: "succeeded",
            createdAt: recordedAt,
          },
        },
        {
          eventId: `evt_refunded_${paymentId}` as never,
          eventType: "payments.payment-refunded",
          occurredAt: recordedAt as never,
          payload: {
            paymentId,
            buyerAccountId: "acc_buyer",
            refundId,
            amount,
            balanceCreditRefundAmount: "0.00",
            currencyCode: "usd",
            processorStatus: "refunded",
            refundedAt: recordedAt,
            sellerPayouts: [],
            orderRefundAmounts: [],
            refundedOrderAmounts: [],
            orderRefundCaps: [],
          },
        },
      ],
    });
  }

  async function appendReservation(coverageId: string, remedyId: string, occurredAt: string) {
    const store = createPostgresEventStore({ pool: pools.settlement });
    await store.appendToStream({
      streamId: "settlement.protection-reserve-usd",
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventId: `evt_reserved_${coverageId}` as never,
          eventType: "settlement.protection-coverage.reserved.v1",
          occurredAt: occurredAt as never,
          payload: {
            coverageId,
            remedyId,
            supportRequestId: `sup_${coverageId}`,
            reservedAmount: "40.00",
            currencyCode: "usd",
            policyVersion: "coverage-1",
            occurredAt,
          },
        },
      ],
    });
  }

  async function allocation(
    refundId: string,
    paymentId: string,
    remedyId: string,
    coverageId: string,
    updatedAt: string,
  ) {
    await pools.settlement.query(
      `INSERT INTO settlement_refund_liability_allocations (
         refund_id, payment_id, remedy_id, coverage_id, currency_code,
         seller_funded_amount, platform_funded_amount, funding_kind,
         reconciliation_status, updated_at, last_stream_version
       ) VALUES ($1, $2, $3, $4, 'usd', 0, 40, 'platform-funded', 'authorized', $5, 1)`,
      [refundId, paymentId, remedyId, coverageId, updatedAt],
    );
  }

  it("holds a young refund, then processes it and a later payment once the reservation fact exists", async () => {
    const now = new Date().toISOString();
    await allocation("rfd_wait", "pay_wait", "rmd_wait", "cov_wait", now);
    await appendPayment("pay_wait", "rfd_wait", "40.00", now);
    await appendPayment("pay_later", null, "0.00", now);
    const runner = paymentRunner();

    await expect(runner.runOnce()).rejects.toSatisfy(isTransientProjectionError);
    expect(
      (await pools.settlement.query("SELECT 1 FROM settlement_payment_sources WHERE payment_id = 'pay_later'")).rows,
    ).toHaveLength(0);

    await appendReservation("cov_wait", "rmd_wait", now);
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: expect.any(Number) });

    expect(
      (await pools.settlement.query("SELECT 1 FROM settlement_payment_sources WHERE payment_id = 'pay_later'")).rows,
    ).toHaveLength(1);
    const liability = await pools.settlement.query<{ reconciliation_status: string }>(
      "SELECT reconciliation_status FROM settlement_refund_liability_allocations WHERE refund_id = 'rfd_wait'",
    );
    expect(liability.rows[0]?.reconciliation_status).toBe("reconciled");
    const settled = await pools.settlement.query(
      `SELECT 1 FROM event_store_events
       WHERE stream_id = 'settlement.protection-reserve-usd'
         AND event_type = 'settlement.protection-coverage.settled.v1'
         AND payload->>'coverageId' = 'cov_wait'`,
    );
    expect(settled.rows).toHaveLength(1);
  });

  it("quarantines a recent refund after an explicit reservation rejection", async () => {
    const now = new Date().toISOString();
    await allocation("rfd_rejected", "pay_rejected", "rmd_rejected", "cov_rejected", now);
    await createPostgresEventStore({ pool: pools.settlement }).appendToStream({
      streamId: "settlement.protection-reserve-usd",
      expectedVersion: "no_stream",
      context,
      events: [
        {
          eventId: "evt_rejected_cov_rejected" as never,
          eventType: "settlement.protection-coverage.rejected.v1",
          occurredAt: now as never,
          payload: {
            coverageId: "cov_rejected",
            remedyId: "rmd_rejected",
            supportRequestId: "sup_rejected",
            requestedAmount: "40.00",
            currencyCode: "usd",
            reasonCode: "insufficient-funds",
            idempotencyKey: "idem_rejected",
            occurredAt: now,
          },
        },
      ],
    });
    await appendPayment("pay_rejected", "rfd_rejected", "40.00", now);
    await expect(paymentRunner().runOnce()).resolves.toMatchObject({ processed: expect.any(Number) });
    const liability = await pools.settlement.query<{ reconciliation_status: string }>(
      "SELECT reconciliation_status FROM settlement_refund_liability_allocations WHERE refund_id = 'rfd_rejected'",
    );
    expect(liability.rows[0]?.reconciliation_status).toBe("quarantined");
  });

  it("does not wait for an old refund with no reservation fact", async () => {
    const old = new Date(Date.now() - 16 * 60 * 1000).toISOString();
    await allocation("rfd_old", "pay_old", "rmd_old", "cov_old", old);
    await appendPayment("pay_old", "rfd_old", "40.00", old);
    await pools.payments.query("UPDATE event_store_events SET occurred_at = $1, recorded_at = $1 WHERE event_id = $2", [
      old,
      "evt_refunded_pay_old",
    ]);
    await expect(paymentRunner().runOnce()).resolves.toMatchObject({ processed: expect.any(Number) });
    const liability = await pools.settlement.query<{ reconciliation_status: string }>(
      "SELECT reconciliation_status FROM settlement_refund_liability_allocations WHERE refund_id = 'rfd_old'",
    );
    expect(liability.rows[0]?.reconciliation_status).toBe("quarantined");
  });
});
