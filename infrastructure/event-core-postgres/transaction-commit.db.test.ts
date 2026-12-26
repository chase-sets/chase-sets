import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createPgPool } from "./pool";
import { createPostgresEventStore } from "./event-store";
import { createIsolatedPostgresTestSchema, type IsolatedPostgresTestSchema } from "./postgres-db-test-support";
import {
  isPgConnectionLevelError,
  isPgRetryableTransientError,
  PgTransactionRolledBackError,
  withPgTransaction,
  type PgQueryable,
} from "./types";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

describeDb("a transaction whose swallowed failure turns COMMIT into a rollback", () => {
  let schema: IsolatedPostgresTestSchema;

  beforeAll(async () => {
    schema = await createIsolatedPostgresTestSchema(databaseUrl!, "transaction_commit");
    await schema.pool.query("CREATE TABLE written (id text PRIMARY KEY)");
  });
  beforeEach(async () => {
    await schema.reset();
    await schema.pool.query("TRUNCATE written");
  });
  afterAll(async () => {
    await schema.close();
  });

  const written = async () => (await schema.pool.query<{ id: string }>("SELECT id FROM written ORDER BY id")).rows;
  const swallowFailure = (db: PgQueryable) => db.query("SELECT 1 / 0").catch(() => undefined);

  it.each([undefined, "repeatable read"] as const)(
    "refuses to report a write that was not made (isolation %s)",
    async (isolationLevel) => {
      const afterCommit = vi.fn(async () => undefined);
      const failure = await withPgTransaction(
        schema.pool,
        async (db) => {
          await db.query("INSERT INTO written (id) VALUES ('lost')");
          await swallowFailure(db);
          return "written";
        },
        { ...(isolationLevel ? { isolationLevel } : {}), afterCommit },
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(PgTransactionRolledBackError);
      expect(afterCommit).not.toHaveBeenCalled();
      expect(await written()).toEqual([]);
      // Nothing was written, for certain: this is neither a lost connection nor contention.
      expect(isPgConnectionLevelError(failure)).toBe(false);
      expect(isPgRetryableTransientError(failure)).toBe(false);
    },
  );

  it("returns a healthy connection to the pool after a refused commit", async () => {
    const pids: number[] = [];
    const single = createPgPool(databaseUrl!, { max: 1 });
    try {
      const pid = async (db: PgQueryable) =>
        pids.push((await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid);
      await withPgTransaction(single, async (db) => {
        await pid(db);
        await swallowFailure(db);
      }).catch(() => undefined);
      await withPgTransaction(single, pid);
      expect(pids[1]).toBe(pids[0]);
    } finally {
      await (single as unknown as { end: () => Promise<void> }).end();
    }
  });

  it("commits when the swallowed failure stayed inside a savepoint", async () => {
    await withPgTransaction(schema.pool, async (db) => {
      await db.query("INSERT INTO written (id) VALUES ('kept')");
      await db.query("SAVEPOINT optional");
      await swallowFailure(db);
      await db.query("ROLLBACK TO SAVEPOINT optional");
    });
    expect(await written()).toEqual([{ id: "kept" }]);
  });

  it("gets PostgreSQL's answer to COMMIT from the pool every runtime uses", async () => {
    const client = await schema.pool.connect();
    try {
      await client.query("BEGIN");
      expect(await client.query("COMMIT")).toMatchObject({ command: "COMMIT" });
      await client.query("BEGIN");
      await swallowFailure(client);
      expect(await client.query("COMMIT")).toMatchObject({ command: "ROLLBACK" });
    } finally {
      client.release();
    }
  });

  describe("a wake notice that fails in a caller-owned transaction", () => {
    const notificationFailed = vi.fn();
    const eventStore = () =>
      createPostgresEventStore({
        pool: schema.pool,
        wakeNotifications: { enabled: true, observer: { notificationFailed } },
      });
    const append = (stream: string) => ({
      streamId: stream,
      expectedVersion: "no_stream" as const,
      context: {
        tenantId: "tenant" as never,
        audit: { performedByUserId: "user_test" as never, forAccountId: "account_test" as never },
      },
      events: [{ eventType: "test.recorded", payload: { stream } }],
    });
    /** Puts a failing pg_notify in front of the built-in one, for one transaction. */
    const refuseNotices = async (db: PgQueryable) => {
      await db.query(
        `CREATE FUNCTION ${schema.schemaName}.pg_notify(text, text) RETURNS void LANGUAGE plpgsql
         AS $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = '57014'; END $$`,
      );
      await db.query(`SET LOCAL search_path = ${schema.schemaName}, pg_catalog`);
    };

    it.each(["one stream", "several streams"])("is reported by the append to %s, not lost with it", async (scope) => {
      notificationFailed.mockReset();
      const store = eventStore();
      const failure = await withPgTransaction(schema.pool, async (db) => {
        await refuseNotices(db);
        return scope === "one stream"
          ? store.appendToStreamInTransaction(db, append("test.a"))
          : store.appendToStreamsInTransaction(db, [append("test.a"), append("test.b")]);
      }).catch((error: unknown) => error);

      // The statement timeout keeps its own code, so runners and handlers retry it as they do elsewhere.
      expect(failure).toMatchObject({ code: "concurrency_conflict", details: { postgresCode: "57014" } });
      expect(notificationFailed).toHaveBeenCalledOnce();
      expect(await store.readStream({ streamId: "test.a" })).toEqual([]);
    });

    it("cannot fail because of its size", async () => {
      const store = createPostgresEventStore({
        pool: schema.pool,
        wakeNotifications: { enabled: true, source: "x".repeat(9_000), maxPayloadBytes: 1_000_000 },
      });
      await withPgTransaction(schema.pool, (db) => store.appendToStreamInTransaction(db, append("test.large")));
      expect(await store.readStream({ streamId: "test.large" })).toHaveLength(1);
    });
  });
});
