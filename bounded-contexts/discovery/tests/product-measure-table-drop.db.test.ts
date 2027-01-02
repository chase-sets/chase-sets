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
import { module as discoveryModule } from "../index";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI)
  throw new Error("TEST_DATABASE_URL is required for Discovery product measure table DB tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;
const migrationId = "20270103_discovery_market_product_measures_dropped";

describeDb("dropping the table with one shipping measure row per product", () => {
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["discovery"], "discovery_measure_table_drop");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pool = createMultiContextTestPools(urls).discovery;
  });
  beforeEach(async () => resetMultiContextTestSchemas({ discovery: pool }));
  afterAll(async () => {
    if (pool) await closeMultiContextTestPools({ discovery: pool });
  });

  const relations = async () =>
    (
      await pool.query<{ relname: string }>(
        "SELECT relname FROM pg_class WHERE relnamespace = current_schema()::regnamespace ORDER BY relname",
      )
    ).rows.map(({ relname }) => relname);

  it("leaves everything else, and waits no longer for a reader than a bootstrap may", async () => {
    await bootstrapContextDatabase(discoveryModule, pool);
    const fresh = await relations();
    expect(fresh).not.toContain("discovery_market_product_measures");

    // The table as the releases before this one left it.
    await pool.query(`
      CREATE UNLOGGED TABLE discovery_market_product_measures (
        catalog_item_id text NOT NULL,
        product_id text NOT NULL,
        measure_snapshot jsonb NOT NULL,
        updated_at timestamptz NOT NULL,
        PRIMARY KEY (catalog_item_id, product_id)
      );
      CREATE INDEX discovery_market_product_measures_catalog_idx
        ON discovery_market_product_measures (catalog_item_id);
      INSERT INTO discovery_market_product_measures VALUES ('cat_old', 'cat_old::raw', '{}', now());`);
    await pool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [migrationId]);

    const reader = await pool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query("SELECT 1 FROM discovery_market_product_measures");
      await expect(
        bootstrapContextDatabase(discoveryModule, pool, {
          lockTimeoutMs: 100,
          lockTimeoutRetryBudgetMs: 4_500,
          lockTimeoutRetryBaseDelayMs: 1,
          lockTimeoutRetryJitterMs: 0,
        }),
      ).rejects.toThrow(/lock_timeout for (?:[2-9]|\d{2,}) attempts/);
      expect(await relations()).toContain("discovery_market_product_measures");
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }

    await bootstrapContextDatabase(discoveryModule, pool);
    expect(await relations()).toEqual(fresh);
  }, 60_000);
});
