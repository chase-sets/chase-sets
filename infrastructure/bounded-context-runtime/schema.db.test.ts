import type { BcSchemaMigration } from "@chase-sets/bounded-context-module";
import {
  createPgPool,
  type PgPoolClient,
  type PgQueryResult,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bootstrapContextDatabase, SCHEMA_MIGRATIONS_TABLE, type SchemaBootstrapOptions } from "./schema";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "./test-support";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

const contextName = "runtime";
const schemaSql = "CREATE TABLE IF NOT EXISTS data_step_writes (source text NOT NULL);";
const migrationId = "20261017_data_step_example";
const description = "Write through a data step and a statement.";
const ledgerCheckSql = `SELECT 1 FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = $1`;
const ledgerInsertSql = `INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (migration_id, description, applied_at) VALUES ($1, $2, now())`;
const stepWriteSql = "INSERT INTO data_step_writes (source) VALUES ($1)";
const statementWriteSql = "INSERT INTO data_step_writes (source) VALUES ('statement')";
const invalidIndexReadMarker = "NOT index_row.indisvalid";
/** A successful bootstrap asks for these after its last migration. */
const unloggedReadMarker = "relation.relpersistence = 'u'";
const indexMigration: BcSchemaMigration = {
  migrationId,
  description,
  statements: ["CREATE INDEX CONCURRENTLY IF NOT EXISTS data_step_writes_source_idx ON data_step_writes (source)"],
};
const shortLockWaits: SchemaBootstrapOptions = {
  lockTimeoutMs: 100,
  lockTimeoutRetryBudgetMs: 1_000,
  lockTimeoutRetryBaseDelayMs: 50,
  lockTimeoutRetryJitterMs: 0,
};

type ForwardedSql = Readonly<{ sql: string; values?: readonly unknown[] }>;

describeDb("applies a migration data step atomically", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<typeof contextName, PgTransactionalPool>>;
  let urls: Readonly<Record<typeof contextName, string>>;
  // deadlock_timeout is superuser-only, so the deadlock fixture's writer runs as the harness admin on this test database.
  let adminOnRuntime: PgTransactionalPool | undefined;

  beforeAll(async () => {
    urls = createMultiContextTestDatabaseUrls(databaseUrl!, [contextName], "schema_data_step");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools[contextName];
    const adminUrl = new URL(databaseUrl!);
    adminUrl.pathname = new URL(urls[contextName]).pathname;
    adminOnRuntime = createPgPool(adminUrl.toString(), { max: 1 });
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrap([], pool);
  });
  afterAll(async () => {
    try {
      await (adminOnRuntime as unknown as { end: () => Promise<void> } | undefined)?.end();
    } finally {
      await closeMultiContextTestPools(pools);
    }
  });

  it("applies the step, its statements and its ledger row once", async () => {
    let stepCalls = 0;
    const migration = dataStepMigration(async (db) => {
      stepCalls += 1;
      await writeFromStep(db, "step");
      await db.query("SAVEPOINT data_step_row");
      await writeFromStep(db, "discarded");
      await db.query("ROLLBACK TO SAVEPOINT data_step_row");
      await db.query("RELEASE SAVEPOINT data_step_row");
    });

    const first = observeForwardedSql(pool);
    await bootstrap([migration], first.pool);
    const second = observeForwardedSql(pool);
    await bootstrap([migration], second.pool);

    expect(migrationSql(first.forwarded)).toEqual([
      ledgerCheckSql,
      "BEGIN",
      stepWriteSql,
      "SAVEPOINT data_step_row",
      stepWriteSql,
      "ROLLBACK TO SAVEPOINT data_step_row",
      "RELEASE SAVEPOINT data_step_row",
      statementWriteSql,
      ledgerInsertSql,
      "COMMIT",
    ]);
    expect(migrationSql(second.forwarded)).toEqual([ledgerCheckSql]);
    expect(stepCalls).toBe(1);
    expect(await writes()).toEqual(["statement", "step"]);
    expect(await ledgerRows()).toEqual([migrationId]);
  });

  it("upgrades the prior configuration-epoch schema and ledgers it exactly once", async () => {
    await pool.query(
      "DROP TABLE event_configuration_guard_history, event_configuration_journal_heads, event_configuration_store_identity",
    );
    await pool.query(`DELETE FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = $1`, [
      "20261022_configuration_epoch_closure",
    ]);
    await pool.query("INSERT INTO data_step_writes (source) VALUES ('prior-schema-business-row')");
    await bootstrap([], pool);
    await bootstrap([], pool);
    const tables = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('event_configuration_guard_history', 'event_configuration_journal_heads', 'event_configuration_store_identity')",
    );
    expect(tables.rows[0]?.count).toBe("3");
    const ledger = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = $1`,
      ["20261022_configuration_epoch_closure"],
    );
    expect(ledger.rows[0]?.count).toBe("1");
    expect(await writes()).toEqual(["prior-schema-business-row"]);
  });

  it("upgrades the prior owner-stream schema, preserves business data and ledgers it once", async () => {
    await pool.query(
      "DROP TABLE event_owner_stream_reservations, event_owner_stream_invalidations, event_request_terminals, event_owner_stream_inbound_evidence",
    );
    await pool.query(`DELETE FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = $1`, [
      "20261028_owner_stream_reservations",
    ]);
    await pool.query("INSERT INTO data_step_writes (source) VALUES ('prior-owner-stream-business-row')");
    const first = observeForwardedSql(pool);
    await bootstrap([], first.pool);
    const second = observeForwardedSql(pool);
    await bootstrap([], second.pool);
    const creates = first.forwarded.filter((entry) =>
      entry.sql.includes("CREATE TABLE IF NOT EXISTS event_owner_stream_reservations"),
    );
    expect(creates).toHaveLength(1);
    expect(first.forwarded.findIndex((entry) => entry === creates[0])).toBeGreaterThan(
      first.forwarded.findIndex(
        (entry) => entry.sql === ledgerCheckSql && entry.values?.[0] === "20261028_owner_stream_reservations",
      ),
    );
    expect(
      second.forwarded.some((entry) =>
        entry.sql.includes("CREATE TABLE IF NOT EXISTS event_owner_stream_reservations"),
      ),
    ).toBe(false);
    const tables = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM information_schema.tables WHERE table_schema = current_schema() AND table_name IN ('event_owner_stream_reservations', 'event_owner_stream_invalidations', 'event_request_terminals', 'event_owner_stream_inbound_evidence')",
    );
    expect(tables.rows[0]?.count).toBe("4");
    const ledger = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = $1`,
      ["20261028_owner_stream_reservations"],
    );
    expect(ledger.rows[0]?.count).toBe("1");
    expect(await writes()).toEqual(["prior-owner-stream-business-row"]);
  });

  it.each([undefined, "40P01"])(
    "leaves no write or ledger row after a step failure (%s), then applies once",
    async (code) => {
      let stepCalls = 0;
      const failure = Object.assign(new Error("data step failed after writing"), { code });
      const migration = dataStepMigration(async (db) => {
        stepCalls += 1;
        if (stepCalls === 2) {
          expect(await writes()).toEqual([]);
          expect(await ledgerRows()).toEqual([]);
        }
        await writeFromStep(db, "step");
        if (stepCalls === 1) throw failure;
      });

      if (code === undefined) {
        await expect(bootstrap([migration], pool)).rejects.toBe(failure);
        expect(await writes()).toEqual([]);
        expect(await ledgerRows()).toEqual([]);
      }

      await bootstrap([migration], pool, { lockTimeoutRetryBaseDelayMs: 1, lockTimeoutRetryJitterMs: 0 });
      await bootstrap([migration], pool);
      expect(stepCalls).toBe(2);
      expect(await writes()).toEqual(["statement", "step"]);
      expect(await ledgerRows()).toEqual([migrationId]);
    },
  );

  it("retries a schema bootstrap aborted as a deadlock victim", async () => {
    await pool.query("CREATE TABLE schema_deadlock_a (id text); CREATE TABLE schema_deadlock_b (id text)");
    const writer = await adminOnRuntime!.connect();
    let gate: PgPoolClient | undefined;
    let writerPid = 0;
    const backendIds: number[] = [];
    const bootstrapDeadlockTimeoutsMs: number[] = [];
    const failures: { code: unknown; rolledBack: boolean }[] = [];
    let writerResult: Promise<unknown> | undefined;
    let bootstrapResult: Promise<unknown> | undefined;
    const observedPool: PgTransactionalPool = {
      query: pool.query.bind(pool),
      async connect() {
        const client = await pool.connect();
        try {
          await client.query("SET statement_timeout = '8s'");
          const backend = (
            await client.query<{ pid: number; deadlock_timeout_ms: number }>(
              "SELECT pg_backend_pid() AS pid, setting::int AS deadlock_timeout_ms FROM pg_settings WHERE name = 'deadlock_timeout'",
            )
          ).rows[0]!;
          expect(backend.deadlock_timeout_ms).toBe(1_000);
          backendIds.push(backend.pid);
          bootstrapDeadlockTimeoutsMs.push(backend.deadlock_timeout_ms);
        } catch (error) {
          client.release(error);
          throw error;
        }
        return {
          async query<Row = Record<string, unknown>>(
            sql: string,
            values?: readonly unknown[],
          ): Promise<PgQueryResult<Row>> {
            try {
              return await client.query<Row>(sql, values);
            } catch (error) {
              if (sql.includes("ADD COLUMN IF NOT EXISTS before_deadlock")) {
                const columns = await pool.query(
                  "SELECT 1 FROM information_schema.columns WHERE table_name = 'schema_deadlock_a' AND column_name = 'before_deadlock'",
                );
                failures.push({ code: (error as { code?: unknown }).code, rolledBack: columns.rows.length === 0 });
                expect(await writerResult).toBeUndefined();
              }
              throw error;
            }
          },
          release: (error?: unknown) => client.release(error),
        };
      },
    };

    async function waitForLocks(predicate: (locks: readonly Lock[]) => boolean): Promise<readonly Lock[]> {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const result = await pool.query<Lock>(
          `SELECT pid, relation::regclass::text AS relation, mode, granted, locktype
           FROM pg_locks WHERE pid = ANY($1::int[])`,
          [[writerPid, ...backendIds]],
        );
        if (predicate(result.rows)) return result.rows;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      throw new Error("Schema deadlock fixture did not reach its required lock graph within 5000ms.");
    }

    type Lock = { pid: number; relation: string | null; mode: string; granted: boolean; locktype: string };
    try {
      gate = await pool.connect();
      writerPid = (await writer.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      await writer.query("BEGIN; SET LOCAL deadlock_timeout = '30s'; SET LOCAL statement_timeout = '8s'");
      expect(
        (await writer.query<{ deadlock_timeout: string }>("SHOW deadlock_timeout")).rows[0]?.deadlock_timeout,
      ).toBe("30s");
      await writer.query("LOCK TABLE schema_deadlock_b IN ACCESS EXCLUSIVE MODE");
      await writer.query("INSERT INTO schema_deadlock_b VALUES ('writer committed')");
      await gate.query("SELECT pg_advisory_lock(11198, 1)");
      bootstrapResult = bootstrapContextDatabase(
        {
          contextName,
          schemaSql: `ALTER TABLE schema_deadlock_a ADD COLUMN IF NOT EXISTS before_deadlock text;
          SELECT pg_advisory_xact_lock(11198, 1);
          ALTER TABLE schema_deadlock_b ADD COLUMN IF NOT EXISTS after_deadlock text;`,
        },
        observedPool,
        { lockTimeoutRetryBaseDelayMs: 1, lockTimeoutRetryJitterMs: 0 },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );

      await waitForLocks((locks) =>
        locks.some((lock) => lock.pid === backendIds[0] && lock.locktype === "advisory" && !lock.granted),
      );
      writerResult = writer
        .query("INSERT INTO schema_deadlock_a VALUES ('writer committed')")
        .then(async () => {
          await writer.query("COMMIT");
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      await waitForLocks((locks) =>
        locks.some(
          (lock) =>
            lock.pid === writerPid &&
            lock.relation === "schema_deadlock_a" &&
            lock.mode === "RowExclusiveLock" &&
            !lock.granted,
        ),
      );
      await gate.query("SELECT pg_advisory_unlock(11198, 1)");
      const graph = await waitForLocks((locks) =>
        locks.some((lock) => lock.pid === backendIds[0] && lock.relation === "schema_deadlock_b" && !lock.granted),
      );
      expect(graph).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pid: backendIds[0],
            relation: "schema_deadlock_a",
            mode: "AccessExclusiveLock",
            granted: true,
          }),
          expect.objectContaining({
            pid: backendIds[0],
            relation: "schema_deadlock_b",
            mode: "AccessExclusiveLock",
            granted: false,
          }),
          expect.objectContaining({
            pid: writerPid,
            relation: "schema_deadlock_b",
            mode: "AccessExclusiveLock",
            granted: true,
          }),
          expect.objectContaining({
            pid: writerPid,
            relation: "schema_deadlock_a",
            mode: "RowExclusiveLock",
            granted: false,
          }),
        ]),
      );
      expect(await bootstrapResult).toBeUndefined();
      expect(failures).toEqual([{ code: "40P01", rolledBack: true }]);
      expect(backendIds).toHaveLength(2);
      expect(bootstrapDeadlockTimeoutsMs).toEqual([1_000, 1_000]);
      expect(new Set([...backendIds, writerPid]).size).toBe(3);
      expect((await pool.query("SELECT * FROM schema_deadlock_a")).rows).toEqual([
        { id: "writer committed", before_deadlock: null },
      ]);
      expect((await pool.query("SELECT * FROM schema_deadlock_b")).rows).toEqual([
        { id: "writer committed", after_deadlock: null },
      ]);
      console.log(
        `schema deadlock regression: code=40P01 bootstrapBackends=${backendIds.join(",")} writerBackend=${writerPid} rolledBack=true writerCommitted=true ddlComplete=true bootstrapDeadlockTimeoutMs=${bootstrapDeadlockTimeoutsMs.join(",")} writerDeadlockTimeout=30s`,
      );
    } finally {
      try {
        if (gate) await gate.query("SELECT pg_advisory_unlock_all()");
      } finally {
        try {
          if (writerResult) await writerResult;
          await writer.query("ROLLBACK");
        } finally {
          writer.release(true);
          gate?.release(true);
          if (bootstrapResult) await bootstrapResult;
        }
      }
    }
  });

  it("leaves no write or ledger row when a statement fails after writes, then applies once", async () => {
    const migration: BcSchemaMigration = {
      ...dataStepMigration((db) => writeFromStep(db, "step")),
      statements: [statementWriteSql, "INSERT INTO data_step_prerequisites (source) VALUES ('statement')"],
    };

    await expect(bootstrap([migration], pool)).rejects.toThrow('relation "data_step_prerequisites" does not exist');
    expect(await writes()).toEqual([]);
    expect(await ledgerRows()).toEqual([]);

    await pool.query("CREATE TABLE data_step_prerequisites (source text NOT NULL)");
    await bootstrap([migration], pool);
    await bootstrap([migration], pool);
    expect(await writes()).toEqual(["statement", "step"]);
    expect(await ledgerRows()).toEqual([migrationId]);
  });

  it("retries a lock-timed-out step from scratch through the bootstrap retry loop", async () => {
    await pool.query("CREATE TABLE data_step_locked (source text NOT NULL)");
    const locker = await pool.connect();
    let stepCalls = 0;
    const migration: BcSchemaMigration = {
      ...dataStepMigration(async (db) => {
        stepCalls += 1;
        if (stepCalls === 2) await locker.query("COMMIT");
        await writeFromStep(db, "step");
      }),
      statements: ["INSERT INTO data_step_locked (source) VALUES ('statement')"],
    };

    try {
      await locker.query("BEGIN");
      await locker.query("LOCK TABLE data_step_locked IN ACCESS EXCLUSIVE MODE");
      await bootstrap([migration], pool, {
        lockTimeoutMs: 100,
        lockTimeoutRetryBudgetMs: 30_000,
        lockTimeoutRetryBaseDelayMs: 1,
        lockTimeoutRetryJitterMs: 0,
      });
    } finally {
      locker.release(true);
    }

    expect(stepCalls).toBe(2);
    expect(await writes()).toEqual(["step"]);
    expect((await pool.query("SELECT source FROM data_step_locked")).rows).toEqual([{ source: "statement" }]);
    expect(await ledgerRows()).toEqual([migrationId]);
  });

  it("names the session that holds the lock it waits for, without the values in its statement", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("INSERT INTO data_step_writes (source) VALUES ('buyer@example.test')");
      const { rows } = await holder.query<{ pid: number }>(
        "SELECT pid FROM pg_stat_activity WHERE pid = pg_backend_pid()",
      );
      await holder.query(`SELECT $1::int AS "holder", $x$buyer@example.test$x$, E'it\\'s', 'buyer@example.test'`, [1]);

      const columnMigration = {
        migrationId,
        description,
        statements: ["ALTER TABLE data_step_writes ADD COLUMN IF NOT EXISTS note text NULL"],
      };
      await expect(bootstrap([columnMigration], pool, shortLockWaits)).rejects.toThrow("lock_timeout");

      const prefix = "Schema bootstrap found a session that holds table locks: ";
      const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith(prefix));
      expect(JSON.parse(lines[0]!.slice(prefix.length))).toMatchObject({
        pid: rows[0]!.pid,
        state: "idle in transaction",
        openForSeconds: expect.any(Number),
        locks: expect.arrayContaining(["data_step_writes RowExclusiveLock"]),
        statement: 'SELECT $1::int AS "holder", ...',
      });
      expect(lines.join()).not.toContain("buyer@example.test");
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      log.mockRestore();
    }
    await bootstrap([], pool);
  });

  it("ends a statement whose client is gone, so its locks do not outlive the process", async () => {
    // The setting is read when a session starts, and this suite's pool is older than the migration.
    const later = createMultiContextTestPools(urls)[contextName];
    const sleeping = "SELECT pg_sleep(60), 'abandoned' FROM data_step_writes";
    const running = async () =>
      (
        await pool.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state = 'active' AND query = $1",
          [sleeping],
        )
      ).rows.length;
    const abandoned = await later.connect();
    try {
      await pool.query("INSERT INTO data_step_writes (source) VALUES ('row')");
      const outcome = abandoned.query(sleeping).then(
        () => undefined,
        (error: unknown) => error,
      );
      await expect.poll(running, { timeout: 20_000 }).toBe(1);

      const { connection } = abandoned as unknown as { connection: { stream: { destroy: () => void } } };
      connection.stream.destroy();

      expect(await outcome).toBeInstanceOf(Error);
      await expect.poll(running, { timeout: 20_000 }).toBe(0);
    } finally {
      abandoned.release(true);
      await closeMultiContextTestPools({ [contextName]: later });
    }
  }, 60_000);

  it("rejects CONCURRENTLY in a data step migration's statements before its ledger check", async () => {
    let stepCalls = 0;
    const migration: BcSchemaMigration = {
      ...dataStepMigration(async (db) => {
        stepCalls += 1;
        await writeFromStep(db, "step");
      }),
      statements: ["create index concurrently if not exists data_step_writes_source_idx on data_step_writes (source)"],
    };

    const baseline = observeForwardedSql(pool);
    await bootstrap([], baseline.pool);
    const observed = observeForwardedSql(pool);
    const failure = await bootstrap([migration], observed.pool).catch((error: unknown) => error);

    // A successful bootstrap also ends with a look for unlogged tables and the invalid index report.
    expect(observed.forwarded).toEqual(
      baseline.forwarded.filter(
        ({ sql }) => !sql.includes(unloggedReadMarker) && !sql.includes(invalidIndexReadMarker),
      ),
    );
    expect(stepCalls).toBe(0);
    expect(failure).toMatchObject({
      message: `Schema migration ${migrationId} has a data step, so its statements run in a transaction and cannot use CONCURRENTLY.`,
    });
    expect(await writes()).toEqual([]);
    expect(await ledgerRows()).toEqual([]);
  });

  it("refuses a step's CREATE INDEX CONCURRENTLY before forwarding it", async () => {
    const migration = dataStepMigration(async (db) => {
      await db.query("CREATE INDEX CONCURRENTLY data_step_writes_source_idx ON data_step_writes (source)");
    });

    const observed = observeForwardedSql(pool);
    const failure = await bootstrap([migration], observed.pool).catch((error: unknown) => error);

    expect(migrationSql(observed.forwarded)).toEqual([ledgerCheckSql, "BEGIN", "ROLLBACK"]);
    expect(failure).toMatchObject({
      message: `Schema migration ${migrationId} data step SQL cannot use CONCURRENTLY inside the migration transaction.`,
    });
    expect(await writes()).toEqual([]);
    expect(await writesIndexes()).toEqual([]);
    expect(await ledgerRows()).toEqual([]);
  });

  it("keeps statement-only migrations outside a transaction", async () => {
    const createIndexSql =
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS data_step_writes_source_idx ON data_step_writes (source)";
    const migration: BcSchemaMigration = { migrationId, description, statements: [createIndexSql] };

    const observed = observeForwardedSql(pool);
    await bootstrap([migration], observed.pool);

    expect(migrationSql(observed.forwarded)).toEqual([
      ledgerCheckSql,
      expect.stringContaining(invalidIndexReadMarker),
      createIndexSql,
      expect.stringContaining(invalidIndexReadMarker),
      ledgerInsertSql,
    ]);
    expect(await writesIndexes()).toEqual(["data_step_writes_source_idx"]);
    expect(await ledgerRows()).toEqual([migrationId]);
  });

  it("does not record an interrupted concurrent build, and rebuilds the index on the next bootstrap", async () => {
    const writer = await pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query("INSERT INTO data_step_writes (source) VALUES ('open transaction')");
      await expect(bootstrap([indexMigration], pool, shortLockWaits)).rejects.toThrow("lock_timeout");
      expect(await indexState()).toMatchObject({ valid: false });
      expect(await ledgerRows()).toEqual([]);
      await writer.query("COMMIT");
    } finally {
      writer.release(true);
    }
    const interrupted = await indexState();

    await bootstrap([indexMigration], pool);

    expect(await indexState()).toMatchObject({ valid: true });
    expect((await indexState())?.oid).not.toBe(interrupted?.oid);
    expect(await ledgerRows()).toEqual([migrationId]);
  });

  it("leaves an index alone while another session is still building it", async () => {
    const writer = await pool.connect();
    const builder = await pool.connect();
    let build: Promise<unknown> | undefined;
    try {
      await writer.query("BEGIN");
      await writer.query("INSERT INTO data_step_writes (source) VALUES ('open transaction')");
      build = builder.query("CREATE INDEX CONCURRENTLY data_step_writes_source_idx ON data_step_writes (source)");
      build.catch(() => undefined);
      await expect.poll(indexState).toMatchObject({ valid: false });
      const started = await indexState();

      const observed = observeForwardedSql(pool);
      await expect(bootstrap([indexMigration], observed.pool, shortLockWaits)).rejects.toThrow("lock_timeout");
      expect(observed.forwarded.some((entry) => entry.sql.startsWith('DROP INDEX CONCURRENTLY IF EXISTS "data'))).toBe(
        false,
      );
      expect(await ledgerRows()).toEqual([]);

      await writer.query("COMMIT");
      await build;
      await bootstrap([indexMigration], pool);
      expect(await indexState()).toEqual({ oid: started?.oid, valid: true });
      expect(await ledgerRows()).toEqual([migrationId]);
    } finally {
      writer.release(true);
      await build?.catch(() => undefined);
      builder.release(true);
    }
  });

  it("reports an invalid index whose migration is already recorded, without failing the bootstrap", async () => {
    await pool.query("INSERT INTO data_step_writes (source) VALUES ('same'), ('same')");
    await expect(
      pool.query("CREATE UNIQUE INDEX CONCURRENTLY data_step_writes_source_idx ON data_step_writes (source)"),
    ).rejects.toMatchObject({ code: "23505" });
    await pool.query(`INSERT INTO ${SCHEMA_MIGRATIONS_TABLE} (migration_id, description) VALUES ($1, $2)`, [
      migrationId,
      description,
    ]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await bootstrap([indexMigration], pool);
      // Another warning may name the tables of earlier cases that are still unlogged.
      const told = warn.mock.calls.filter(([line]) => String(line).includes("invalid index"));
      expect(told).toEqual([[expect.stringContaining("invalid index data_step_writes_source_idx")]]);
    } finally {
      warn.mockRestore();
    }
    expect(await indexState()).toMatchObject({ valid: false });
  });

  it("lets events be appended while the boot schema of a current database is still being applied", async () => {
    const gate = await pool.connect();
    const writer = await pool.connect();
    let bootstrapResult: Promise<unknown> | undefined;
    try {
      await gate.query("SELECT pg_advisory_lock(11198, 2)");
      bootstrapResult = bootstrapContextDatabase(
        { contextName, schemaSql: `${schemaSql} SELECT pg_advisory_xact_lock(11198, 2);` },
        pool,
        { lockTimeoutMs: 30_000 },
      ).then(
        () => undefined,
        (error: unknown) => error,
      );
      await expect
        .poll(
          async () =>
            (
              await writer.query(
                "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 11198 AND objid = 2 AND NOT granted",
              )
            ).rows.length,
        )
        .toBe(1);

      await writer.query("SET lock_timeout = '1s'");
      await appendEvent(writer);
      expect((await writer.query("SELECT event_id FROM event_store_events")).rows).toEqual([{ event_id: "evt_1" }]);
      await writer.query("SELECT * FROM event_subscription_applications");
    } finally {
      await gate.query("SELECT pg_advisory_unlock_all()");
      expect(await bootstrapResult).toBeUndefined();
      gate.release(true);
      writer.release(true);
    }
  });

  it("upgrades event tables from an earlier release once, and keeps their rows", async () => {
    await appendEvent(pool);
    await pool.query(`ALTER TABLE event_store_events DROP COLUMN trace_state, ADD COLUMN correlation_id text;
      ALTER TABLE event_subscription_checkpoints DROP COLUMN lease_owner_id;
      ALTER TABLE event_projection_group_generations DROP COLUMN previous_generation_retain_until;
      ALTER TABLE event_subscription_applications DROP COLUMN lease_fencing_token;
      CREATE INDEX event_store_events_stream_idx ON event_store_events (stream_id, stream_version);
      CREATE INDEX event_store_events_global_idx ON event_store_events (global_position);
      CREATE INDEX event_store_events_type_idx ON event_store_events (event_type);
      CREATE INDEX event_store_events_tenant_global_idx ON event_store_events (tenant_id, global_position);
      CREATE INDEX event_store_events_tenant_type_global_idx
        ON event_store_events (tenant_id, event_type, global_position);
      CREATE INDEX event_store_events_context_category_type_global_idx
        ON event_store_events (stream_context_name, stream_category, event_type, global_position);
      CREATE INDEX event_store_events_context_category_global_idx
        ON event_store_events (stream_context_name, stream_category, global_position)`);
    await pool.query(`DELETE FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = ANY($1)`, [
      [
        "20261228_event_store_table_upgrades",
        "20261228_event_store_redundant_indexes",
        "20270101_event_store_unneeded_indexes",
      ],
    ]);

    await bootstrap([], pool);
    const second = observeForwardedSql(pool);
    await bootstrap([], second.pool);

    const columns = await pool.query<{ name: string }>(
      `SELECT table_name || '.' || column_name AS name FROM information_schema.columns
       WHERE table_schema = current_schema() AND column_name = ANY($1) AND table_name LIKE 'event\\_%' ORDER BY 1`,
      [["trace_state", "correlation_id", "lease_owner_id", "previous_generation_retain_until", "lease_fencing_token"]],
    );
    expect(columns.rows.map((row) => row.name)).toEqual([
      "event_projection_group_generations.previous_generation_retain_until",
      "event_store_events.trace_state",
      "event_subscription_applications.lease_fencing_token",
      "event_subscription_applications.lease_owner_id",
      "event_subscription_checkpoints.lease_fencing_token",
      "event_subscription_checkpoints.lease_owner_id",
    ]);
    const indexes = await pool.query<{ name: string }>(
      "SELECT indexname AS name FROM pg_indexes WHERE tablename = 'event_store_events' ORDER BY 1",
    );
    expect(indexes.rows.map((row) => row.name)).toEqual([
      "event_store_events_event_id_key",
      "event_store_events_pkey",
      "event_store_events_stream_prefix_global_idx",
      "event_store_events_stream_version_uk",
      "event_store_events_type_global_idx",
    ]);
    expect((await pool.query("SELECT event_id FROM event_store_events")).rows).toEqual([{ event_id: "evt_1" }]);
    expect(
      second.forwarded.filter((entry) => /ALTER (TABLE|SEQUENCE)|(CREATE|DROP) INDEX CONC/.test(entry.sql)),
    ).toEqual([]);
  });

  async function indexState(): Promise<Readonly<{ oid: string; valid: boolean }> | undefined> {
    const result = await pool.query<{ oid: string; valid: boolean }>(
      "SELECT indexrelid::text AS oid, indisvalid AS valid FROM pg_index WHERE indexrelid = to_regclass('data_step_writes_source_idx')",
    );
    return result.rows[0];
  }

  async function appendEvent(db: PgQueryable): Promise<void> {
    await db.query(
      "INSERT INTO event_store_streams (stream_id, current_version, updated_at) VALUES ('runtime.example-1', 1, now())",
    );
    await db.query(`INSERT INTO event_store_events (
        event_id, stream_id, stream_version, tenant_id, stream_context_name, stream_category, event_type, payload,
        occurred_at, recorded_at, performed_by_user_id, for_account_id
      ) VALUES ('evt_1', 'runtime.example-1', 1, 'tenant_1', 'runtime', 'runtime.example', 'runtime.example.created',
        '{}', now(), now(), 'user_1', 'account_1')`);
  }

  function bootstrap(
    schemaMigrations: readonly BcSchemaMigration[],
    target: PgTransactionalPool,
    options?: SchemaBootstrapOptions,
  ): Promise<void> {
    return bootstrapContextDatabase({ contextName, schemaSql, schemaMigrations }, target, options);
  }

  async function writes(): Promise<readonly string[]> {
    const result = await pool.query<{ source: string }>("SELECT source FROM data_step_writes ORDER BY source");
    return result.rows.map((row) => row.source);
  }

  async function writesIndexes(): Promise<readonly string[]> {
    const result = await pool.query<{ indexname: string }>(
      "SELECT indexname FROM pg_indexes WHERE tablename = 'data_step_writes' ORDER BY indexname",
    );
    return result.rows.map((row) => row.indexname);
  }

  async function ledgerRows(): Promise<readonly string[]> {
    const result = await pool.query<{ migration_id: string }>(
      `SELECT migration_id FROM ${SCHEMA_MIGRATIONS_TABLE} WHERE migration_id = $1`,
      [migrationId],
    );
    return result.rows.map((row) => row.migration_id);
  }
});

describeDb("logs projection tables", () => {
  let pool: PgTransactionalPool;
  let pools: Readonly<Record<typeof contextName, PgTransactionalPool>>;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, [contextName], "schema_logged_tables");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    pool = pools[contextName];
  });
  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrap();
  });
  afterAll(() => closeMultiContextTestPools(pools));

  const bootstrap = (options: SchemaBootstrapOptions = {}) =>
    bootstrapContextDatabase({ contextName, schemaSql, schemaMigrations: [] }, pool, {
      ...shortLockWaits,
      logTables: "all",
      ...options,
    });
  const unlogged = async () =>
    (
      await pool.query<{ relname: string }>(
        "SELECT relname FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' AND relpersistence = 'u' ORDER BY relname",
      )
    ).rows.map(({ relname }) => relname);
  const markers = "event_projection_recovery_markers";
  /** A database from before tables were logged: these and the markers are unlogged. */
  const before = async (sql: string) => {
    await pool.query(sql);
    await pool.query(`ALTER TABLE ${markers} SET UNLOGGED`);
    await pool.query(`INSERT INTO ${markers} VALUES ('subscription', 'cards:v1', 7, now())`);
  };
  /** Somebody reads the table for as long as `during` takes, or until it asks for the end. */
  const reading = async (table: string, during: (end: () => Promise<unknown>) => Promise<void>) => {
    const reader = await pool.connect();
    try {
      await reader.query("BEGIN");
      await reader.query(`SELECT FROM ${table}`);
      await during(() => reader.query("COMMIT"));
    } finally {
      await reader.query("ROLLBACK");
      reader.release();
    }
  };
  const isAskedFor = (table: string) =>
    vi.waitFor(
      async () =>
        expect(
          (await pool.query("SELECT FROM pg_locks WHERE relation = $1::regclass AND NOT granted", [table])).rows,
        ).toHaveLength(1),
      { timeout: 10_000, interval: 10 },
    );
  let warned: ReturnType<typeof vi.spyOn>;
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    logged = vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    // It tries a table again by itself, and leaves the bootstrap's own tries alone.
    expect(logged.mock.calls.flat().join()).not.toContain("retryable failure");
    vi.restoreAllMocks();
  });
  const expectLeft = (tables: readonly string[], givenUp: readonly string[] = [], why = "Left to the next release") =>
    expect(warned.mock.calls).toEqual([
      [
        [
          `[unlogged-tables] runtime: ${tables.length + givenUp.length} left, which a database crash empties.`,
          ...(givenUp.length > 0
            ? [`Too slow to log in a release, and no later one tries again: ${givenUp.join(", ")}.`]
            : []),
          `${why}: ${tables.join(", ")}.`,
        ].join(" "),
      ],
    ]);
  /** An index that is built again with its table, for as long as `body` takes. */
  const building = (body: string) =>
    pool.query(
      `CREATE OR REPLACE FUNCTION slowly(text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$ BEGIN ${body} RETURN $1; END $$`,
    );
  const within = (ms: number) => ({ logTables: { beginUntil: Date.now() + 60_000, endAt: Date.now() + ms } });

  it("leaves no table of a new database unlogged", async () => {
    expect(await unlogged()).toEqual([]);
  });

  it("leaves a table that is being read, and the recovery markers, to the next bootstrap", async () => {
    await before(`CREATE UNLOGGED TABLE c_sets (id text PRIMARY KEY);
      CREATE UNLOGGED TABLE b_cards (id text PRIMARY KEY, set_id text REFERENCES c_sets (id), other_id text REFERENCES b_cards (id));
      CREATE UNLOGGED TABLE a_pages (id text PRIMARY KEY REFERENCES b_cards (id));
      INSERT INTO c_sets VALUES ('base');
      INSERT INTO b_cards VALUES ('one', 'base', 'one');
      INSERT INTO a_pages VALUES ('one')`);

    await reading("a_pages", async () => {
      await bootstrap();
      expect(await unlogged()).toEqual(["a_pages", markers]);
      expectLeft(["a_pages", markers]);
    });

    warned.mockClear();
    await bootstrap();
    expect(await unlogged()).toEqual([]);
    expect(warned).not.toHaveBeenCalled();
    const { rows } = await pool.query(
      `SELECT a_pages.id, set_id, last_global_position::int AS marker FROM a_pages JOIN b_cards USING (id), ${markers}`,
    );
    expect(rows).toEqual([{ id: "one", set_id: "base", marker: 7 }]);
  });

  it("begins no database's tables once its time is up, and only tells of them where it is not asked to", async () => {
    await before("CREATE UNLOGGED TABLE a_pages (id text PRIMARY KEY)");
    await bootstrap({ logTables: null });
    expect(warned).not.toHaveBeenCalled();
    for (const logTables of [undefined, "count", { beginUntil: Date.now(), endAt: Date.now() + 60_000 }] as const) {
      warned.mockClear();
      await bootstrap({ logTables });
      expectLeft(["a_pages", markers], [], typeof logTables === "object" ? undefined : "Not logged here");
    }
    expect(await unlogged()).toEqual(["a_pages", markers]);
    await bootstrap(within(60_000));
    expect(await unlogged()).toEqual([]);
  });

  it("leaves the table that its time ends in, and gives one up that had the whole time", async () => {
    await building("");
    await before(`CREATE UNLOGGED TABLE a_slow (id text); CREATE INDEX a_slow_idx ON a_slow (slowly(id));
      INSERT INTO a_slow VALUES ('one'); CREATE UNLOGGED TABLE b_cards (id text); ANALYZE a_slow`);
    await building("PERFORM pg_sleep(600);");

    await bootstrap(within(3_000));
    expect(await unlogged()).toEqual(["a_slow", markers]);
    expectLeft(["a_slow", markers]);

    for (const again of ["PERFORM pg_sleep(600);", ""]) {
      await building(again);
      warned.mockClear();
      await bootstrap(within(3_000));
      expectLeft([markers], ["a_slow"]);
    }
    expect(await unlogged()).toEqual(["a_slow", markers]);

    await pool.query("COMMENT ON TABLE a_slow IS NULL");
    await bootstrap(within(60_000));
    expect(await unlogged()).toEqual([]);
    expect((await pool.query("SELECT id FROM a_slow")).rows).toEqual([{ id: "one" }]);
  });

  it("gives no table up that somebody canceled, or whose comment somebody is in the way of", async () => {
    await building("");
    await before(`CREATE UNLOGGED TABLE a_slow (id text); CREATE INDEX a_slow_idx ON a_slow (slowly(id));
      INSERT INTO a_slow VALUES ('one')`);
    await building("PERFORM pg_sleep(600);");
    const isInWork = () =>
      vi.waitFor(
        async () => {
          const { rows } = await pool.query<{ pid: number }>(
            "SELECT pid FROM pg_locks WHERE relation = 'a_slow'::regclass AND mode = 'AccessExclusiveLock' AND granted",
          );
          expect(rows).toHaveLength(1);
          return rows[0]!.pid;
        },
        { timeout: 10_000, interval: 10 },
      );

    const canceled = bootstrap(within(60_000));
    await pool.query("SELECT pg_cancel_backend($1)", [await isInWork()]);
    await canceled;
    expectLeft(["a_slow", markers]);

    warned.mockClear();
    const other = await pool.connect();
    try {
      const late = bootstrap({ ...within(3_000), lockTimeoutMs: 200 });
      await isInWork();
      await other.query("BEGIN");
      // It has the lock as soon as the bootstrap gives the table up.
      await other.query("LOCK TABLE a_slow IN SHARE UPDATE EXCLUSIVE MODE");
      await late;
      expectLeft(["a_slow", markers]);
    } finally {
      await other.query("ROLLBACK");
      other.release();
    }
    await building("");
    await bootstrap();
    expect(await unlogged()).toEqual([]);
  });

  it("leaves a table that the disk has no room for", async () => {
    await building("");
    await before(`CREATE UNLOGGED TABLE a_slow (id text); CREATE INDEX a_slow_idx ON a_slow (slowly(id));
      INSERT INTO a_slow VALUES ('one')`);
    await building("RAISE EXCEPTION USING ERRCODE = 'disk_full';");
    await bootstrap();
    expectLeft(["a_slow", markers]);
    await building("");
    await bootstrap();
    expect(await unlogged()).toEqual([]);
  });

  it("lets readers through between two tries for a table's lock", async () => {
    await before("CREATE UNLOGGED TABLE a_pages (id text PRIMARY KEY)");
    const other = await pool.connect();
    try {
      await reading("a_pages", async (end) => {
        const running = bootstrap({ lockTimeoutMs: 200 });
        await isAskedFor("a_pages");
        // Behind the waiting lock, and answered although the first reader is still there.
        await other.query("SELECT FROM a_pages");
        expect(await unlogged()).toContain("a_pages");
        await end();
        await running;
      });
      expect(await unlogged()).toEqual([]);
    } finally {
      other.release();
    }
  });

  it("names tables that refer to each other and keeps the recovery markers unlogged", async () => {
    await before(`CREATE UNLOGGED TABLE a_pages (id text PRIMARY KEY);
      CREATE UNLOGGED TABLE b_cards (id text PRIMARY KEY REFERENCES a_pages (id));
      ALTER TABLE a_pages ADD FOREIGN KEY (id) REFERENCES b_cards (id);
      CREATE UNLOGGED TABLE c_sets (id text PRIMARY KEY)`);

    await bootstrap();
    expect(await unlogged()).toEqual(["a_pages", "b_cards", markers]);
    expectLeft(["a_pages", "b_cards", markers]);
  });
});

function dataStepMigration(dataStep: NonNullable<BcSchemaMigration["dataStep"]>): BcSchemaMigration {
  return { migrationId, description, statements: [statementWriteSql], dataStep };
}

async function writeFromStep(db: PgQueryable, source: string): Promise<void> {
  await db.query(stepWriteSql, [source]);
}

function observeForwardedSql(
  pool: PgTransactionalPool,
): Readonly<{ pool: PgTransactionalPool; forwarded: readonly ForwardedSql[] }> {
  const forwarded: ForwardedSql[] = [];

  return {
    forwarded,
    pool: {
      query<Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>> {
        return pool.query<Row>(sql, values);
      },
      async connect() {
        const client = await pool.connect();
        return {
          query<Row = Record<string, unknown>>(sql: string, values?: readonly unknown[]): Promise<PgQueryResult<Row>> {
            forwarded.push(values === undefined ? { sql: normalizeSql(sql) } : { sql: normalizeSql(sql), values });
            return client.query<Row>(sql, values);
          },
          release: (error?: unknown) => client.release(error),
        };
      },
    },
  };
}

/** The migration's own SQL, without the look for unlogged tables and the invalid index report that end a successful bootstrap. */
function migrationSql(all: readonly ForwardedSql[]): readonly string[] {
  const forwarded = all.filter((entry) => !entry.sql.includes(unloggedReadMarker));
  const start = forwarded.findIndex((entry) => entry.values?.includes(migrationId));
  const reset = forwarded.findIndex((entry) => entry.sql === "RESET lock_timeout");
  const end = forwarded[reset - 1]?.sql.includes(invalidIndexReadMarker) ? reset - 1 : reset;
  return start === -1 ? [] : forwarded.slice(start, end).map((entry) => entry.sql);
}

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}
