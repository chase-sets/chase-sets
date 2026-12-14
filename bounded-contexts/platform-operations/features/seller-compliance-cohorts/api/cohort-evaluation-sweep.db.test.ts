import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { createPgPool, createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPolicyHistoryReader } from "@chase-sets/platform-policy/policy-history-reader";
import { module as platformOperationsModule } from "../../../index";
import { readCohortSweepCheckpoint } from "../read-model/cohort-queries";
import { createCohortEvaluationRuntime } from "./cohort-evaluation-runtime";

const url = process.env.TEST_DATABASE_URL;
if (!url && process.env.CI) throw new Error("TEST_DATABASE_URL is required for cohort sweep tests.");
const describeDb = url ? describe : describe.skip;
const closePool = async (pool: PgTransactionalPool | undefined) =>
  (pool as unknown as { end(): Promise<void> } | undefined)?.end();

// A one-connection client pool stands in for a size-1 PgBouncer transaction pool: a second checkout while the first
// connection is held can only wait, so a tick that nests checkouts fails on the acquisition timeout instead.
describeDb("seller compliance cohort sweep on a single-connection pool", () => {
  let pools: Record<"platform-operations", PgTransactionalPool>;
  let singleUrl: string;
  let single: PgTransactionalPool | undefined;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(url!, ["platform-operations"], "synthetic_cohort_sweep_single");
    await ensureMultiContextTestDatabases(url!, urls);
    pools = createMultiContextTestPools(urls);
    singleUrl = urls["platform-operations"];
  });
  beforeEach(async () => {
    await closePool(single);
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(platformOperationsModule, pools["platform-operations"]);
    single = createPgPool(singleUrl, { max: 1, connectionTimeoutMillis: 3_000 });
  });
  afterAll(async () => {
    await closePool(single);
    await closeMultiContextTestPools(pools);
  });

  it("completes a tick that reads policy history and evaluates a changed seller", async () => {
    await pools["platform-operations"].query(
      `INSERT INTO platform_operations_seller_compliance_sales
         (payment_id, order_id, seller_account_id, sale_state, occurred_at, change_sequence, recorded_at, changed_at)
       VALUES ('synthetic-payment', 'synthetic-order', 'synthetic-seller', 'captured',
         '2026-12-01T00:00:00Z', 1, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    );
    const runtime = createCohortEvaluationRuntime({
      pool: single!,
      historyReader: createPolicyHistoryReader({
        pool: single!,
        eventStore: createPostgresEventStore({ pool: single! }),
      }),
    });
    const tick = "2026-12-14T00:00:00.000Z";

    await expect(runtime.runTick({ tick, limit: 100 })).resolves.toEqual({ processed: 1, failed: 0 });

    expect(await readCohortSweepCheckpoint(single!)).toMatchObject({
      lastCompletedSnapshot: "1",
      currentSnapshot: null,
      sellerCursor: "synthetic-seller",
      lastEvaluationAt: tick,
      evaluationAt: null,
    });
    const failures = await single!.query(
      "SELECT count(*)::int AS count FROM platform_operations_seller_compliance_evaluation_failures",
    );
    expect(failures.rows[0]).toEqual({ count: 0 });
  });
});
