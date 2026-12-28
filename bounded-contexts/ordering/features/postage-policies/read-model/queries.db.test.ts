import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { module as orderingModule } from "../../../index";
import { getPostagePolicy } from "./queries";

const databaseBaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseBaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = databaseBaseUrl ? describe : describe.skip;
const contextNames = ["ordering"] as const;

describeDb("postage policy history reads", () => {
  let pools: Readonly<Record<(typeof contextNames)[number], PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseBaseUrl!, contextNames, "ordering_postage_history_queries");
    await ensureMultiContextTestDatabases(databaseBaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.ordering.query(orderingModule.schemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it("orders same-time revisions across a digit boundary by numeric history id", async () => {
    const db = pools.ordering;
    await db.query(
      `INSERT INTO ordering_postage_policy_pages (
         policy_id, label, status, policy_version, payload, effective_from,
         effective_until, created_by_user_id, created_at, updated_at
       ) VALUES ($1, 'History test', 'active', 'postage-test', '{"policyVersion":"postage-test"}',
         '2026-01-01T00:00:00Z', NULL, 'usr_history', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      ["pol_history"],
    );
    await db.query(
      `INSERT INTO ordering_postage_policy_history (
         history_id, policy_id, event_type, actor_user_id, reason, status, policy_version,
         payload, effective_from, effective_until, recorded_at
       )
       SELECT n, $1, 'ordering.postage-policy.revised', 'usr_history', NULL, 'active', 'postage-test',
         '{}'::jsonb, '2026-01-01T00:00:00Z', NULL, '2026-12-28T00:00:00Z'
       FROM generate_series(95, 106) AS n`,
      ["pol_history"],
    );

    const result = await getPostagePolicy(db, "pol_history");
    expect(result?.history.map((row) => row.history_id)).toEqual(
      Array.from({ length: 12 }, (_, index) => String(106 - index)),
    );
  });
});
