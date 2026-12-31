import { randomInt } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createPgPool, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapPlatformControlPlane, createPostgresEvidenceWindowRegistration } from "./control-plane";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
const windowId = "0123456789abcdef0123456789abcdef";

describe("evidence-window journal principal against Postgres", () => {
  let pools: Readonly<Record<"control", PgTransactionalPool>>;
  let adminOnControl: PgTransactionalPool;

  beforeAll(async () => {
    if (!adminDatabaseUrl) {
      throw new Error("TEST_DATABASE_URL is required for platform-runtime evidence-window principal DB tests.");
    }
    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, ["control"], "platform_ew_principal");
    await ensureMultiContextTestDatabases(adminDatabaseUrl, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
    const adminUrl = new URL(adminDatabaseUrl);
    adminUrl.pathname = new URL(databaseUrls.control).pathname;
    adminOnControl = createPgPool(adminUrl.toString(), { max: 1 });
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapPlatformControlPlane(pools.control);
  });

  afterAll(async () => {
    if (adminOnControl) await (adminOnControl as unknown as { end: () => Promise<void> }).end();
    if (pools) await closeMultiContextTestPools(pools);
  });

  it("records the ledgered migration once across repeated fleet boots", async () => {
    await bootstrapPlatformControlPlane(pools.control);
    await bootstrapPlatformControlPlane(pools.control);
    const ledger = await pools.control.query<{ count: number }>(
      `SELECT count(*)::integer AS count FROM bounded_context_schema_migrations
       WHERE migration_id = '20261020_evidence_window_journal_principal_write_refusal'`,
    );
    expect(ledger.rows[0]?.count).toBe(1);
    const triggers = await pools.control.query<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'evidence_window'::regclass AND NOT tgisinternal`,
    );
    expect(triggers.rows.map(({ tgname }) => tgname)).toEqual(["evidence_window_refuse_journal_principal_write"]);
  });

  it("refuses a window write by a run-named journal role that may lock the window, and by no other role", async () => {
    const registration = createPostgresEvidenceWindowRegistration(pools.control);
    const opened = await registration.open({ windowId, retentionSeconds: 3_600 });
    const run = randomInt(1, 2 ** 47);
    const client = await adminOnControl.connect();
    // Roles belong to the whole server, so they are created and used inside one transaction that never commits.
    const writeAs = async (role: string) => {
      await client.query("BEGIN");
      try {
        await client.query(`CREATE ROLE ${role} NOLOGIN`);
        await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await client.query(`GRANT SELECT, UPDATE (version) ON evidence_window TO ${role}`);
        await client.query(`SET LOCAL ROLE ${role}`);
        const locked = await client.query("SELECT 1 FROM evidence_window WHERE window_id = $1 FOR SHARE", [windowId]);
        expect(locked.rows).toHaveLength(1);
        return await client.query("UPDATE evidence_window SET version = version WHERE false").catch((error) => error);
      } finally {
        await client.query("ROLLBACK");
      }
    };
    try {
      expect(await writeAs(`evidence_window_journal_${run}_1`)).toMatchObject({
        code: "42501",
        message: "evidence-window-journal-principal-write-refused",
      });
      expect(await writeAs(`evidence_window_other_${run}_1`)).toMatchObject({ rowCount: 0 });
    } finally {
      client.release();
    }

    // The runtime principal keeps its registration authority.
    await expect(registration.close({ windowId, expectedVersion: opened.version })).resolves.toMatchObject({
      state: "closed",
      version: opened.version + 1,
    });
  });
});
