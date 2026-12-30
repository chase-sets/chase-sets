import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as settlementModule } from "../../../index";
import {
  claimPayoutProviderAttempt,
  isPayoutProviderAttemptHeldByAnother,
  listSettlementProviderOperationsForPayout,
  recordSettlementProviderOperationFailed,
  recordSettlementProviderOperationPending,
  recordSettlementProviderOperationSucceeded,
  releasePayoutProviderAttempt,
  renewPayoutProviderAttempt,
  renewPayoutReconciliationWorkClaim,
  reopenSettlementProviderOperation,
} from "./queries";

// phantom-SQL rule: exercised against a real Postgres sandbox
// (TEST_DATABASE_URL, see .env.sandbox.local / dev:bootstrap), never mocked.
const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["settlement"] as const;

describeDb("settlement payout provider attempt (one holder at a time)", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>> | undefined;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "payout_provider_attempt");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    pool = pools.settlement;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ settlement: pool });
    await pool.query(settlementModule.schemaSql);
  });

  afterAll(async () => {
    if (pools) {
      await closeMultiContextTestPools(pools);
    }
  });

  const claim = (payoutId: string, attemptId: string, ttlMs = 60_000) =>
    claimPayoutProviderAttempt(pool, { payoutId, attemptId, ttlMs });
  const renew = (payoutId: string, attemptId: string) =>
    renewPayoutProviderAttempt(pool, { payoutId, attemptId, ttlMs: 60_000 });
  const release = (payoutId: string, attemptId: string) => releasePayoutProviderAttempt(pool, { payoutId, attemptId });
  const heldByAnother = (payoutId: string, attemptId: string | null) =>
    isPayoutProviderAttemptHeldByAnother(pool, { payoutId, attemptId });

  it("keeps the provider account an operation already names when it is recorded again", async () => {
    const record = (operationKey: string, request: Readonly<Record<string, unknown>>) =>
      recordSettlementProviderOperationPending(pool, {
        operationKey,
        providerName: "stripe",
        operationKind: "platform-transfer-create",
        accountId: "acc_seller",
        payoutId: "pyo_a",
        idempotencyKey: `settlement:${operationKey}`,
        request,
      });
    const recorded = async () =>
      Object.fromEntries(
        (await listSettlementProviderOperationsForPayout(pool, "pyo_a")).map((operation) => [
          operation.operation_key,
          operation.request_json,
        ]),
      );

    await record("payout:pyo_a:transfer", { payoutId: "pyo_a", providerReference: "acct_first", amount: "12.21" });
    await record("payout:pyo_a:old-shape", { payoutId: "pyo_a", amount: "12.21" });

    // A caller that read the seller's account before it changed records the operation again.
    await record("payout:pyo_a:transfer", { payoutId: "pyo_a", providerReference: "acct_second", amount: "12.21" });
    await record("payout:pyo_a:old-shape", { payoutId: "pyo_a", providerReference: "acct_second", amount: "12.21" });

    expect(await recorded()).toEqual({
      "payout:pyo_a:transfer": { payoutId: "pyo_a", providerReference: "acct_first", amount: "12.21" },
      // An operation that named no account takes the one it is recorded with.
      "payout:pyo_a:old-shape": { payoutId: "pyo_a", providerReference: "acct_second", amount: "12.21" },
    });
  });

  it("opens an operation again only when it succeeded, and keeps what it was recorded with", async () => {
    const operationKeys = ["review:answered", "review:refused"];
    for (const operationKey of operationKeys) {
      await recordSettlementProviderOperationPending(pool, {
        operationKey,
        providerName: "stripe",
        operationKind: "payout-review-required",
        accountId: "acc_seller",
        payoutId: "pyo_a",
        idempotencyKey: operationKey,
        request: { reason: "The provider could not be asked." },
      });
    }
    await recordSettlementProviderOperationSucceeded(pool, {
      operationKey: "review:answered",
      providerObjectReference: "tr_a",
    });
    await recordSettlementProviderOperationFailed(pool, { operationKey: "review:refused", errorMessage: "Refused." });

    for (const operationKey of operationKeys) {
      await reopenSettlementProviderOperation(pool, { operationKey });
    }

    const [answered, refused] = await listSettlementProviderOperationsForPayout(pool, "pyo_a");
    expect(answered).toMatchObject({
      operation_key: "review:answered",
      status: "pending",
      provider_object_reference: null,
      completed_at: null,
      request_json: { reason: "The provider could not be asked." },
    });
    expect(refused).toMatchObject({ operation_key: "review:refused", status: "failed", error_message: "Refused." });
  });

  it("gives a payout to one caller until that caller releases it", async () => {
    expect(await claim("pyo_a", "first")).toBe(true);
    expect(await claim("pyo_a", "second")).toBe(false);
    expect(await claim("pyo_b", "second")).toBe(true);

    expect(await heldByAnother("pyo_a", "first")).toBe(false);
    expect(await heldByAnother("pyo_a", "second")).toBe(true);
    expect(await heldByAnother("pyo_a", null)).toBe(true);
    expect(await renew("pyo_a", "first")).toBe(true);
    expect(await renew("pyo_a", "second")).toBe(false);

    // Only the holder can release it.
    await release("pyo_a", "second");
    expect(await heldByAnother("pyo_a", null)).toBe(true);

    await release("pyo_a", "first");
    expect(await heldByAnother("pyo_a", null)).toBe(false);
    expect(await renew("pyo_a", "first")).toBe(false);
    expect(await claim("pyo_a", "second")).toBe(true);
    expect(await heldByAnother("pyo_a", "first")).toBe(true);
  });

  it("lets another caller take a hold that ran out and keeps the first caller out from then on", async () => {
    expect(await claim("pyo_a", "first", 1)).toBe(true);
    await pool.query("SELECT pg_sleep(0.05)");

    expect(await heldByAnother("pyo_a", null)).toBe(false);
    // A hold that ran out cannot be extended, even while nobody else has taken it.
    expect(await renew("pyo_a", "first")).toBe(false);

    expect(await claim("pyo_a", "second")).toBe(true);
    expect(await renew("pyo_a", "first")).toBe(false);
    await release("pyo_a", "first");
    expect(await heldByAnother("pyo_a", "first")).toBe(true);
    expect(await renew("pyo_a", "second")).toBe(true);
  });

  it("gives a payout to exactly one of several callers that ask at once", async () => {
    const answers = await Promise.all(Array.from({ length: 8 }, (_, caller) => claim("pyo_a", `caller_${caller}`)));

    expect(answers.filter(Boolean)).toHaveLength(1);
  });

  it("leaves the reconciliation job's own claim on the same payout as it is", async () => {
    await pool.query(
      `INSERT INTO settlement_work_claims (work_kind, entity_id, owner_id, claim_expires_at, attempts, updated_at)
       VALUES ('payout-reconciliation', 'pyo_a', 'worker', now() + interval '1 minute', 1, now())`,
    );

    expect(await claim("pyo_a", "first")).toBe(true);
    await release("pyo_a", "first");

    expect(
      await renewPayoutReconciliationWorkClaim(pool, { payoutId: "pyo_a", claimOwnerId: "worker", claimTtlMs: 60_000 }),
    ).toBe(true);
  });
});
