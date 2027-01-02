import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapPlatformControlPlane } from "./control-plane";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
const migrationId = "20270102_drop_projection_checkpoint_waiters";
// What a process of an earlier release makes at its start, in short: the drop does not look at the columns.
const earlierBootSql = `CREATE TABLE IF NOT EXISTS platform_projection_checkpoint_waiters (
  waiter_id text PRIMARY KEY,
  checkpoint_key text NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_platform_projection_checkpoint_waiters_ready
  ON platform_projection_checkpoint_waiters (checkpoint_key);`;

describe("dropping the projection checkpoint waiters table against Postgres", () => {
  let pools: Readonly<Record<"control", PgTransactionalPool>>;

  const tableExists = async () =>
    (
      await pools.control.query<{ found: boolean }>(
        `SELECT to_regclass('platform_projection_checkpoint_waiters') IS NOT NULL AS found`,
      )
    ).rows[0]?.found;
  const ledgerRows = async () =>
    (
      await pools.control.query<{ count: number }>(
        `SELECT count(*)::integer AS count FROM bounded_context_schema_migrations WHERE migration_id = $1`,
        [migrationId],
      )
    ).rows[0]?.count;
  // The database as the release before left it: the table with a row in it, and no ledger row.
  const asTheReleaseBeforeLeftIt = async () => {
    await pools.control.query(earlierBootSql);
    await pools.control.query(`INSERT INTO platform_projection_checkpoint_waiters VALUES ('waiter-1', 'key-1')`);
    await pools.control.query(`DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1`, [migrationId]);
  };

  beforeAll(async () => {
    if (!adminDatabaseUrl) {
      throw new Error("TEST_DATABASE_URL is required for the checkpoint waiters drop DB tests.");
    }
    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, ["control"], "platform_waiters_drop");
    await ensureMultiContextTestDatabases(adminDatabaseUrl, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapPlatformControlPlane(pools.control);
  });

  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("makes no such table in a new database", async () => {
    expect(await tableExists()).toBe(false);
    expect(await ledgerRows()).toBe(1);
  });

  it("drops the table once, and leaves one that a process of an earlier release makes again", async () => {
    await asTheReleaseBeforeLeftIt();
    await bootstrapPlatformControlPlane(pools.control);
    expect(await tableExists()).toBe(false);
    expect(await ledgerRows()).toBe(1);

    await pools.control.query(earlierBootSql);
    await bootstrapPlatformControlPlane(pools.control);
    expect(await tableExists()).toBe(true);
    expect(await ledgerRows()).toBe(1);
  });

  it("gives up behind a session that holds the table, records nothing, and drops it at the next start", async () => {
    await asTheReleaseBeforeLeftIt();
    const holder = await pools.control.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("LOCK TABLE platform_projection_checkpoint_waiters IN ACCESS SHARE MODE");
      await expect(bootstrapPlatformControlPlane(pools.control)).rejects.toMatchObject({ code: "55P03" });
      expect(await ledgerRows()).toBe(0);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
    }
    expect(await tableExists()).toBe(true);

    await bootstrapPlatformControlPlane(pools.control);
    expect(await tableExists()).toBe(false);
    expect(await ledgerRows()).toBe(1);
  }, 30_000);
});
