import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { eventCorePostgresSchemaSql } from "@chase-sets/event-core-postgres/schema";
import { bootstrapContextDatabase } from "@chase-sets/bounded-context-runtime";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { module as identityModule } from "../index";

const base = process.env.TEST_DATABASE_URL;
if (!base && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
(base ? describe : describe.skip)("identity display-name reservation persistence", () => {
  let pools: Readonly<Record<"identity", PgTransactionalPool>>;
  let pool: PgTransactionalPool;
  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(base!, ["identity"], "identity_reservation_persistence");
    await ensureMultiContextTestDatabases(base!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools.identity;
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas({ identity: pool });
    await pool.query(eventCorePostgresSchemaSql);
  });
  afterAll(async () => {
    if (pools) await closeMultiContextTestPools(pools);
  });

  // Registration writes the reservations and no event stream or projection
  // replays them, so crash recovery must not empty them.
  it("keeps display-name reservations in a logged table on a fresh database and returns a retained one to it", async () => {
    const loggedMigrationId = "20261220_identity_display_name_reservations_logged";
    const persistence = async (tableName: string) =>
      (
        await pool.query<{ relpersistence: string }>(
          "SELECT relpersistence FROM pg_class WHERE oid = to_regclass($1)",
          [tableName],
        )
      ).rows.map((row) => row.relpersistence);
    const ledgerRows = async () =>
      (
        await pool.query<{ migration_id: string }>(
          "SELECT migration_id FROM bounded_context_schema_migrations WHERE migration_id = $1",
          [loggedMigrationId],
        )
      ).rows;
    const reservations = async () =>
      (
        await pool.query(
          "SELECT display_name_key, account_id, display_name, operation_key FROM identity_account_display_name_reservations ORDER BY display_name_key",
        )
      ).rows;

    await bootstrapContextDatabase(identityModule, pool);
    expect(await persistence("identity_account_display_name_reservations")).toEqual(["p"]);
    expect(await persistence("identity_accounts")).toEqual(["u"]);
    expect(await ledgerRows()).toEqual([{ migration_id: loggedMigrationId }]);

    // A database first bootstrapped by a build that still set the table UNLOGGED, holding a reservation.
    await pool.query("ALTER TABLE identity_account_display_name_reservations SET UNLOGGED");
    await pool.query("DELETE FROM bounded_context_schema_migrations WHERE migration_id = $1", [loggedMigrationId]);
    await pool.query(
      "INSERT INTO identity_account_display_name_reservations (display_name_key, account_id, display_name, operation_key) VALUES ('display acc_a', 'acc_a', 'Display acc_a', 'op_1')",
    );
    const retained = await reservations();
    expect(retained).toHaveLength(1);
    expect(await persistence("identity_account_display_name_reservations")).toEqual(["u"]);

    for (let run = 0; run < 2; run++) {
      await bootstrapContextDatabase(identityModule, pool);
      expect(await persistence("identity_account_display_name_reservations")).toEqual(["p"]);
      expect(await ledgerRows()).toEqual([{ migration_id: loggedMigrationId }]);
      expect(await reservations()).toEqual(retained);
    }
  });
});
