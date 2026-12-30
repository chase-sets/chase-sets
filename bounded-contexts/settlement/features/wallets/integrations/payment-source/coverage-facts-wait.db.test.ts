import { beforeAll, beforeEach, afterAll, describe, expect, it } from "vitest";
import { isTransientProjectionError } from "@chase-sets/event-core/projector";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import {
  bootstrapContextDatabase,
  createProjectionAwarePool,
} from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as paymentsModule } from "@chase-sets/payments";
import { module as settlementModule } from "../../../../index";
import { buildSettlementPaymentInputProjectionHandlers } from "./payment-source-projection";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["payments", "settlement"] as const;

describeDb("settlement payment waits for projected coverage facts", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "coverage_facts_wait");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
    await bootstrapContextDatabase(settlementModule, pools.settlement);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("waits for a reservation fact before quarantining a recent platform-funded refund", async () => {
    const now = new Date().toISOString();
    await pools.settlement.query(
      `INSERT INTO settlement_refund_liability_allocations (
         refund_id, payment_id, remedy_id, coverage_id, currency_code,
         seller_funded_amount, platform_funded_amount, funding_kind,
         reconciliation_status, updated_at, last_stream_version
       ) VALUES ($1, $2, $3, $4, 'usd', 0, 40, 'platform-funded', 'authorized', $5, 1)`,
      ["rfd_wait", "pay_wait", "rmd_wait", "cov_wait", now],
    );

    const payments = createPostgresEventStore({ pool: pools.payments });
    const appended = await payments.appendToStream({
      streamId: "payments.payment-pay_wait",
      expectedVersion: "no_stream",
      context: {
        tenantId: "tnt_wait" as never,
        audit: { performedByUserId: "usr_wait" as never, forAccountId: "acc_buyer" as never },
      },
      events: [
        {
          eventId: "evt_refund_wait" as never,
          eventType: "payments.payment-refunded",
          occurredAt: now as never,
          payload: {
            paymentId: "pay_wait",
            refundId: "rfd_wait",
            amount: "40.00",
            currencyCode: "usd",
            processorStatus: "refunded",
            refundedAt: now,
            sellerPayouts: [],
            orderRefundAmounts: [],
            refundedOrderAmounts: [],
            orderRefundCaps: [],
          } as never,
        },
      ],
    });

    const services = settlementModule.createServices(createProjectionAwarePool(pools.settlement), {});
    const handlers = buildSettlementPaymentInputProjectionHandlers(services.db, undefined, {
      getCoverage: async () => null,
      settle: async () => ({ outcome: "applied", coverageId: "cov_wait" }),
      reserve: async () => ({
        outcome: "reserved",
        coverageId: "cov_wait",
        currencyCode: "usd",
        reservedAmount: "40.00",
        rejectionReason: null,
      }),
    } as never);

    await expect(handlers["payments.payment-refunded"]!(toTransportEvent(appended[0]!))).rejects.toSatisfy(
      isTransientProjectionError,
    );
    const allocation = await pools.settlement.query<{ reconciliation_status: string }>(
      "SELECT reconciliation_status FROM settlement_refund_liability_allocations WHERE refund_id = $1",
      ["rfd_wait"],
    );
    expect(allocation.rows[0]?.reconciliation_status).toBe("authorized");
  });
});
