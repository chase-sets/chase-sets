import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import {
  deferWebhookProviderOperationRetry,
  enqueueWebhookProviderOperation,
  listPaymentProviderOperationsNeedingReconciliation,
  releaseProviderOperationClaims,
  reopenParkedRefundEffectOperation,
  webhookProviderOperationKinds,
} from "./queries";
import { readWaitingRefundAges } from "./waiting-refunds";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

describeDb("waiting refunds", () => {
  let pools: Readonly<Record<"payments", PgTransactionalPool>>;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(
      adminDatabaseUrl!,
      ["payments"],
      "payments_waiting_refunds",
    );
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(paymentsModule, pools.payments);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  async function reserve(key: string, minutes: number, kind: (typeof webhookProviderOperationKinds)[number]) {
    await enqueueWebhookProviderOperation(pools.payments, {
      key,
      kind,
      providerName: "stripe",
      accountId: "acc_buyer",
      paymentId: "pay_1",
      targetReference: "pi_1",
      creationProtocol: "reserve-before-send",
    });
    await pools.payments.query(
      `UPDATE payments_provider_operations
       SET created_at = now() - $2::integer * interval '1 minute', updated_at = now() - $2::integer * interval '1 minute'
       WHERE operation_key = $1`,
      [key, minutes],
    );
  }

  const claim = (owner: string, limit: number) =>
    listPaymentProviderOperationsNeedingReconciliation(pools.payments, { limit, claimOwnerId: owner });
  const minutes = async () => {
    const ages = await readWaitingRefundAges(pools.payments);
    return [Math.floor(ages.reservedSeconds / 60), Math.floor(ages.askedSeconds / 60)];
  };

  it("follows a refund from its reservation to its end, and no other operation", async () => {
    expect(await minutes()).toEqual([0, 0]);
    await reserve("detach", 90, "revoked-grant-detach");
    expect(await minutes()).toEqual([0, 0]);

    await reserve("old", 40, "refund-effect");
    await reserve("new", 20, "refund-effect");
    expect(await minutes()).toEqual([40, 0]);

    // A pass that claims all three reaches the first two alone and hands the newest back unasked.
    expect((await claim("first", 3)).map((operation) => operation.operation_key)).toEqual(["detach", "old", "new"]);
    await releaseProviderOperationClaims(pools.payments, { operationKeys: ["new"], ownerId: "first" });
    // Nothing says yet whether the oldest was sent: the pass may hang on it, or have died.
    expect(await minutes()).toEqual([40, 0]);

    // The processor did not answer: the refund has been asked for, also while it waits for its next try.
    await deferWebhookProviderOperationRetry(pools.payments, { operationKey: "old", errorMessage: "No answer." });
    expect(await minutes()).toEqual([20, 40]);

    // The next pass claims the newest and dies. It still counts as unsent.
    expect((await claim("second", 3)).map((operation) => operation.operation_key)).toContain("new");
    expect(await minutes()).toEqual([20, 40]);
    await pools.payments.query(
      "UPDATE payments_provider_operations SET status = CASE operation_key WHEN 'old' THEN 'failed' ELSE 'succeeded' END",
    );
    expect(await minutes()).toEqual([0, 0]);

    // An operator resumes the parked one ten minutes ago. It waits from then on, whatever failed before.
    const resumed = { operationKey: "old", idempotencyKey: "old:2" };
    const reopenedAt = new Date(Date.now() - 10.5 * 60_000).toISOString();
    expect(await reopenParkedRefundEffectOperation(pools.payments, { ...resumed, reopenedAt })).toBe(true);
    expect(await minutes()).toEqual([10, 0]);
  });
});
