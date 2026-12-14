import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { RowLeaseLostError } from "@chase-sets/event-core-postgres/row-lease";
import { module as customerFeedbackModule } from "../../../index";
import { customerFeedbackRetentionLeaseTable } from "../../csat/read-model/schema";
import { customerFeedbackRetentionPolicy } from "../domain/policy";
import { createCustomerFeedbackPrivacyRuntime } from "./runtime";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;
type EndablePool = PgTransactionalPool & Readonly<{ end: () => Promise<void> }>;

const context = {
  tenantId: "tnt_test" as never,
  audit: { performedByUserId: "usr_privacy" as never, forAccountId: "acc_test" as never },
};
const now = "2026-07-14T00:00:00.000Z";

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

// Customer Feedback's PgBouncer pool has one server backend; one client stands in for it, where a session
// advisory lock would be reentrant for every batch and a held client would block every other query.
describeDb("customer feedback response retention lease", { timeout: 30_000 }, () => {
  let pools: Readonly<Record<"customer-feedback", PgTransactionalPool>>;
  let url: string;
  let single: EndablePool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(
      adminDatabaseUrl!,
      ["customer-feedback"],
      "customer_feedback_retention_lease",
    );
    url = urls["customer-feedback"];
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(customerFeedbackModule, pools["customer-feedback"]);
    single = createPgPool(url, { max: 1, connectionTimeoutMillis: 3_000 }) as EndablePool;
  });
  afterEach(async () => {
    await single.end();
  });
  afterAll(async () => closeMultiContextTestPools(pools));

  function runtime(resolvePolicy = async () => ({ value: customerFeedbackRetentionPolicy.defaultValue })) {
    return createCustomerFeedbackPrivacyRuntime({
      pool: single,
      db: single,
      invitations: { executePrivacyByInvitationId: vi.fn() } as never,
      policies: { resolvePolicy } as never,
    });
  }
  const leases = async () =>
    (
      await pools["customer-feedback"].query<{ lease_key: string }>(
        `SELECT lease_key FROM ${customerFeedbackRetentionLeaseTable} ORDER BY lease_key`,
      )
    ).rows;

  it("admits one batch on a shared connection without holding it while the batch runs", async () => {
    const entered = gate();
    const finish = gate();
    const first = runtime(async () => {
      entered.open();
      await finish.opened;
      return { value: customerFeedbackRetentionPolicy.defaultValue };
    }).runRetentionBatch({ runId: "run-first", mode: "execute", now }, context);
    await entered.opened;
    try {
      expect(await leases()).toEqual([{ lease_key: "response-retention" }]);
      await expect(runtime().runRetentionBatch({ runId: "run-second", mode: "execute", now }, context)).rejects.toThrow(
        "already running",
      );
    } finally {
      finish.open();
    }
    await expect(first).resolves.toMatchObject({ runId: "run-first", scannedCount: 0, state: "completed" });
    expect(await leases()).toEqual([]);
    await expect(
      runtime().runRetentionBatch({ runId: "run-third", mode: "execute", now }, context),
    ).resolves.toMatchObject({ runId: "run-third", state: "completed" });
    expect(
      (
        await pools["customer-feedback"].query<{ run_id: string }>(
          "SELECT run_id FROM customer_feedback_retention_runs ORDER BY run_id",
        )
      ).rows,
    ).toEqual([{ run_id: "run-first" }, { run_id: "run-third" }]);
  });

  it("releases the lease when a batch fails", async () => {
    const failure = new Error("synthetic policy failure");
    await expect(
      runtime(async () => {
        throw failure;
      }).runRetentionBatch({ runId: "run-failed", mode: "execute", now }, context),
    ).rejects.toBe(failure);
    expect(await leases()).toEqual([]);
    await expect(
      runtime().runRetentionBatch({ runId: "run-after-failure", mode: "execute", now }, context),
    ).resolves.toMatchObject({ state: "completed" });
  });

  it("refuses the run update of a batch that resumes after another batch took over its lease", async () => {
    const db = pools["customer-feedback"];
    const entered = gate();
    const finish = gate();
    const stale = runtime(async () => {
      entered.open();
      await finish.opened;
      return { value: customerFeedbackRetentionPolicy.defaultValue };
    }).runRetentionBatch({ runId: "run-shared", mode: "execute", now }, context);
    await entered.opened;
    const later = "2026-07-15T00:00:00.000Z";
    try {
      await db.query(
        `UPDATE ${customerFeedbackRetentionLeaseTable} SET expires_at = clock_timestamp() - interval '1 second'`,
      );
      await expect(
        runtime().runRetentionBatch({ runId: "run-shared", mode: "execute", now: later }, context),
      ).resolves.toMatchObject({ runId: "run-shared", state: "completed" });
    } finally {
      finish.open();
    }
    await expect(stale).rejects.toThrow(RowLeaseLostError);
    expect(
      (
        await db.query<{ updated_at: string; completed_at: string }>(
          `SELECT to_json(updated_at)#>>'{}' AS updated_at, to_json(completed_at)#>>'{}' AS completed_at
           FROM customer_feedback_retention_runs WHERE run_id = 'run-shared'`,
        )
      ).rows.map((row) => [Date.parse(row.updated_at), Date.parse(row.completed_at)]),
    ).toEqual([[Date.parse(later), Date.parse(later)]]);
    expect(await leases()).toEqual([]);
  });

  it("refuses a batch while a batch of the previous release holds the session lock", async () => {
    const legacy = await pools["customer-feedback"].connect();
    const lockSql = (fn: string) => `SELECT ${fn}(hashtextextended('customer-feedback:response-retention', 0))`;
    try {
      await legacy.query(lockSql("pg_advisory_lock"));
      await expect(
        runtime().runRetentionBatch({ runId: "run-legacy", mode: "execute", now }, context),
      ).rejects.toThrow("session advisory lock holder");
      expect(
        (await pools["customer-feedback"].query("SELECT run_id FROM customer_feedback_retention_runs")).rows,
      ).toEqual([]);
      expect(await leases()).toEqual([]);
      await legacy.query(lockSql("pg_advisory_unlock"));
    } finally {
      legacy.release();
    }
    await expect(
      runtime().runRetentionBatch({ runId: "run-legacy", mode: "execute", now }, context),
    ).resolves.toMatchObject({ state: "completed" });
  });

  it("refuses while a crashed batch's lease is unexpired and runs once it expires", async () => {
    const db = pools["customer-feedback"];
    await db.query(
      `INSERT INTO ${customerFeedbackRetentionLeaseTable} (lease_key, holder_id, expires_at)
       VALUES ('response-retention', 'crashed-batch', clock_timestamp() + interval '1 hour')`,
    );
    await expect(runtime().runRetentionBatch({ runId: "run-blocked", mode: "execute", now }, context)).rejects.toThrow(
      "already running",
    );
    await db.query(
      `UPDATE ${customerFeedbackRetentionLeaseTable} SET expires_at = clock_timestamp() - interval '1 second'`,
    );
    await expect(
      runtime().runRetentionBatch({ runId: "run-unblocked", mode: "execute", now }, context),
    ).resolves.toMatchObject({ state: "completed" });
    expect(await leases()).toEqual([]);
  });
});
