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
import { claimPaymentCreations, listPaymentsNeedingReconciliation } from "./queries";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

describeDb("payment reconciliation queue", () => {
  let pools: Readonly<Record<"payments", PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      adminDatabaseUrl!,
      ["payments"],
      "payments_reconcile_queue",
    );
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  /** Every payment is one minute newer than the one before it. */
  async function seed(status: "failed" | "pending-confirmation", count: number, oldestAge: string) {
    await pools.payments.query(
      `INSERT INTO payments_payment_pages (
         payment_id, buyer_account_id, amount, processor_amount, marketplace_sales_fee_amount,
         marketplace_checkout_fee_amount, seller_net_amount, currency_code, processor_name, processor_payment_reference,
         processor_status, status, created_at, updated_at, last_stream_version
       )
       SELECT $1 || '_' || turn, 'acc_buyer', 10, 10, 0, 0, 10, 'USD', 'fake', 'pi_' || $1 || '_' || turn, $1, $1,
              now(), now() - $3::interval + turn * interval '1 minute', 1
       FROM generate_series(1, $2::integer) AS turn`,
      [status, count, oldestAge],
    );
  }

  const pass = async (owner: string, limit = 4) =>
    (await listPaymentsNeedingReconciliation(pools.payments, { limit, claimOwnerId: owner, claimTtlMs: 0 })).map(
      (payment) => payment.payment_id,
    );

  it("checks waiting payments first and reaches every failed one over the passes", async () => {
    await seed("failed", 8, "30 days");
    await seed("pending-confirmation", 6, "2 hours");

    expect(await pass("first")).toEqual([
      "pending-confirmation_1",
      "pending-confirmation_2",
      "pending-confirmation_3",
      "failed_1",
    ]);
    expect(await pass("second")).toEqual([
      "pending-confirmation_4",
      "pending-confirmation_5",
      "pending-confirmation_6",
      "failed_2",
    ]);
    const later = [...(await pass("third")), ...(await pass("fourth"))];
    expect(later.filter((id) => id.startsWith("failed"))).toEqual(["failed_3", "failed_4"]);
  });

  it("gives the room waiting payments leave to failed ones", async () => {
    await seed("failed", 8, "30 days");
    await seed("pending-confirmation", 1, "2 hours");

    expect(await pass("first")).toEqual(["pending-confirmation_1", "failed_1", "failed_2", "failed_3"]);
    expect(await pass("second")).toEqual(["pending-confirmation_1", "failed_4", "failed_5", "failed_6"]);
    expect(await pass("only", 1)).toEqual(["pending-confirmation_1"]);
  });

  it("lists the same payments without a claim", async () => {
    await seed("failed", 8, "30 days");
    await seed("pending-confirmation", 6, "2 hours");

    const listed = await listPaymentsNeedingReconciliation(pools.payments, { limit: 4 });
    expect(listed.map((payment) => payment.payment_id)).toEqual(await pass("claimed"));
  });

  it("does not claim a creation again in the pass that already tried it", async () => {
    await pools.payments.query(
      `INSERT INTO payments_provider_operations (
         operation_key, provider_name, operation_kind, payment_id, idempotency_key, status, created_at, updated_at,
         creation_protocol
       )
       SELECT 'op_' || turn, 'fake', 'payment-session-create', 'pay_' || turn, 'key_' || turn, 'pending', now(), now(),
              'record-before-send'
       FROM generate_series(1, 2) AS turn`,
    );
    await pools.payments.query(
      `INSERT INTO payments_work_claims (work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at)
       SELECT 'payment-creation', 'op_' || turn, 'request', now() - interval '1 hour' + turn * interval '1 minute', 1, now()
       FROM generate_series(1, 2) AS turn`,
    );
    const claim = async (tried: readonly string[]) =>
      (await claimPaymentCreations(pools.payments, "scan", 1, 120_000, tried)).map((row) => row.operation_key);

    expect(await claim([])).toEqual(["op_1"]);
    await pools.payments.query("UPDATE payments_work_claims SET claim_expires_at = clock_timestamp()");
    await pools.payments.query(
      "UPDATE payments_work_claims SET claim_expires_at = claim_expires_at - interval '1 day' WHERE entity_id = 'op_1'",
    );
    expect(await claim(["op_1"])).toEqual(["op_2"]);
    expect(await claim(["op_1", "op_2"])).toEqual([]);
  });
});
