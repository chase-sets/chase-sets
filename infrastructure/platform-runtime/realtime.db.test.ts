import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { withPgTransaction, type PgPoolClient, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "@chase-sets/bounded-context-runtime/test-support";
import { bootstrapPlatformControlPlane } from "./control-plane";
import { decodeRealtimeCursor, encodeRealtimeCursor } from "./realtime-cursor";
import {
  createPostgresRealtimeStreamLimiter,
  pruneExpiredRealtimePatchesWithAdvisoryLock,
  readRealtimeContextHeads,
  readRealtimePatches,
  recordRealtimeProjectionPatch,
  realtimeOutboxSchemaSql,
} from "./realtime";
import { executeRetentionSweepBatch, platformControlRetentionSweeps } from "./retention-sweep";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;

describe("realtime outbox Postgres integration", () => {
  let pools: Readonly<Record<"realtime", PgTransactionalPool>>;

  beforeAll(async () => {
    if (!adminDatabaseUrl) {
      throw new Error("TEST_DATABASE_URL is required for platform-runtime realtime DB tests.");
    }

    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["realtime"], "platform_realtime");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await pools.realtime.query(realtimeOutboxSchemaSql);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  it("applies the outbox schema idempotently with required tables and indexes", async () => {
    await pools.realtime.query(realtimeOutboxSchemaSql);

    const tables = await pools.realtime.query<{ table_name: string }>(
      `SELECT table_name
       FROM information_schema.tables
       WHERE table_schema = 'public'
         AND table_name IN (
           'realtime_projection_outbox',
           'realtime_projection_outbox_topics',
           'realtime_projection_topic_heads'
         )
       ORDER BY table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      "realtime_projection_outbox",
      "realtime_projection_outbox_topics",
      "realtime_projection_topic_heads",
    ]);

    const indexes = await pools.realtime.query<{ indexname: string }>(
      `SELECT indexname
       FROM pg_indexes
       WHERE schemaname = 'public'
         AND indexname IN (
           'realtime_projection_outbox_expires_idx',
           'realtime_projection_outbox_outbox_idx',
           'realtime_projection_outbox_topics_outbox_idx',
           'realtime_projection_topic_heads_outbox_idx'
         )
       ORDER BY indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      "realtime_projection_outbox_expires_idx",
      "realtime_projection_outbox_outbox_idx",
      "realtime_projection_outbox_topics_outbox_idx",
      "realtime_projection_topic_heads_outbox_idx",
    ]);
  });

  it("records idempotent patches, indexes topics, and replays in outbox order", async () => {
    const activeRecordedAt = new Date(Date.now() - 60_000).toISOString();

    await recordRealtimeProjectionPatch(pools.realtime, {
      sourceGlobalPosition: "1",
      projectionName: "discovery-market-projection",
      patchKey: "listing:list_1",
      topics: ["public:market", "listing:list_1"],
      recordedAt: activeRecordedAt,
      retentionMs: 30 * 24 * 60 * 60 * 1000,
      patch: {
        kind: "projection.patch",
        context: "discovery",
        projection: "discovery-market-projection",
        topics: ["listing:list_1", "public:market"],
        changes: [
          {
            op: "upsert",
            entity: "discovery.marketListing",
            id: "list_1",
            value: { listing_id: "list_1", status: "active" },
          },
        ],
      },
    });
    await recordRealtimeProjectionPatch(pools.realtime, {
      sourceGlobalPosition: "1",
      projectionName: "discovery-market-projection",
      patchKey: "listing:list_1",
      topics: ["listing:list_1"],
      recordedAt: activeRecordedAt,
      retentionMs: 30 * 24 * 60 * 60 * 1000,
      patch: {
        kind: "projection.patch",
        context: "discovery",
        projection: "discovery-market-projection",
        topics: ["listing:list_1"],
        changes: [
          {
            op: "summary",
            entity: "discovery.marketSummary",
            id: "item_1",
            value: { active_listing_count: 1 },
          },
        ],
      },
    });
    await recordRealtimeProjectionPatch(pools.realtime, {
      sourceGlobalPosition: "2",
      projectionName: "discovery-market-projection",
      patchKey: "listing:list_2",
      topics: ["listing:list_2"],
      recordedAt: activeRecordedAt,
      retentionMs: 30 * 24 * 60 * 60 * 1000,
      patch: {
        kind: "projection.patch",
        context: "discovery",
        projection: "discovery-market-projection",
        topics: ["listing:list_2"],
        changes: [
          {
            op: "remove",
            entity: "discovery.marketListing",
            id: "list_2",
          },
        ],
      },
    });

    const topics = await pools.realtime.query<{ topic: string }>(
      `SELECT topic
       FROM realtime_projection_outbox_topics
       ORDER BY topic`,
    );
    expect(topics.rows.map((row) => row.topic)).toEqual(["listing:list_1", "listing:list_2"]);
    const heads = await pools.realtime.query<{ topic: string; outbox_id: string }>(
      `SELECT topic, outbox_id::text
       FROM realtime_projection_topic_heads
       ORDER BY topic`,
    );
    expect(heads.rows).toEqual([
      { topic: "listing:list_1", outbox_id: "1" },
      { topic: "listing:list_2", outbox_id: "3" },
    ]);

    const replay = await readRealtimePatches(
      [{ contextName: "discovery", db: pools.realtime }],
      ["listing:list_1", "listing:list_2"],
      {},
      10,
      { pruneExpired: false },
    );

    expect(replay.expiredContexts).toEqual([]);
    expect(replay.messages.map((message) => message.outboxId)).toEqual(["1", "3"]);
    expect(replay.cursor).toEqual({ discovery: "3" });
    expect(replay.messages.map((message) => message.payload.changes[0].op)).toEqual(["summary", "remove"]);
  });

  it.each(["9223372036854775807", "9223372036854775808"])(
    "reads a topic nothing was recorded for from position %s",
    async (position) => {
      const cursor = decodeRealtimeCursor(encodeRealtimeCursor({ discovery: position }));

      const replay = await readRealtimePatches(
        [{ contextName: "discovery", db: pools.realtime }],
        ["listing:list_1"],
        cursor,
        10,
        { pruneExpired: false },
      );

      expect(replay.messages).toEqual([]);
    },
  );

  it("fails the write whose wake notice PostgreSQL refused, instead of losing it silently", async () => {
    await pools.realtime.query(
      `CREATE FUNCTION public.pg_notify(text, text) RETURNS void LANGUAGE plpgsql
       AS $$ BEGIN RAISE EXCEPTION 'canceling statement due to statement timeout' USING ERRCODE = '57014'; END $$`,
    );
    await expect(
      withPgTransaction(pools.realtime, async (db) => {
        await db.query("SET LOCAL search_path = public, pg_catalog");
        await recordRealtimeProjectionPatch(db, {
          sourceGlobalPosition: "1",
          projectionName: "discovery-market-projection",
          patchKey: "listing:list_1",
          topics: ["public:market"],
          patch: {
            kind: "projection.patch",
            context: "discovery",
            projection: "discovery-market-projection",
            topics: ["public:market"],
            changes: [
              { op: "upsert", entity: "discovery.marketListing", id: "list_1", value: { listing_id: "list_1" } },
            ],
          },
        });
      }),
    ).rejects.toMatchObject({ code: "57014" });
    expect((await pools.realtime.query("SELECT 1 FROM realtime_projection_outbox")).rows).toEqual([]);
  });

  it("does not expose a later realtime patch while an earlier outbox id is still in flight", async () => {
    const firstClient = await pools.realtime.connect();
    let firstClientReleased = false;
    await firstClient.query("BEGIN");
    await recordRealtimeProjectionPatch(
      firstClient,
      patchInput({
        sourceGlobalPosition: "1",
        patchKey: "listing:first",
        listingId: "first",
        recordedAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    );

    const secondWrite = recordRealtimeProjectionPatch(
      pools.realtime,
      patchInput({
        sourceGlobalPosition: "2",
        patchKey: "listing:second",
        listingId: "second",
        recordedAt: new Date(Date.now() - 30_000).toISOString(),
      }),
    );

    try {
      await expect(hasSettledWithin(secondWrite, 50)).resolves.toBe(false);
      await expect(
        readRealtimePatches(
          [{ contextName: "discovery", db: pools.realtime }],
          ["listing:first", "listing:second"],
          {},
          10,
          {
            pruneExpired: false,
          },
        ),
      ).resolves.toMatchObject({
        messages: [],
        cursor: {},
      });

      await firstClient.query("COMMIT");
      firstClient.release();
      firstClientReleased = true;
      await secondWrite;

      const replay = await readRealtimePatches(
        [{ contextName: "discovery", db: pools.realtime }],
        ["listing:first", "listing:second"],
        {},
        10,
        { pruneExpired: false },
      );

      expect(replay.expiredContexts).toEqual([]);
      expect(replay.messages.map((message) => message.outboxId)).toEqual(["1", "2"]);
      expect(replay.messages.map((message) => message.payload.changes[0].id)).toEqual(["first", "second"]);
      expect(replay.cursor).toEqual({ discovery: "2" });
    } finally {
      await cleanupOpenClient(firstClient, firstClientReleased);
      await secondWrite.catch(() => undefined);
    }
  });

  it("prunes expired rows and cascades topic index rows", async () => {
    await recordRealtimeProjectionPatch(pools.realtime, {
      sourceGlobalPosition: "1",
      projectionName: "discovery-market-projection",
      patchKey: "listing:list_1",
      topics: ["listing:list_1"],
      recordedAt: "2020-01-01T00:00:00.000Z",
      retentionMs: 1,
      patch: {
        kind: "projection.patch",
        context: "discovery",
        projection: "discovery-market-projection",
        topics: ["listing:list_1"],
        changes: [
          {
            op: "remove",
            entity: "discovery.marketListing",
            id: "list_1",
          },
        ],
      },
    });

    await expect(pruneExpiredRealtimePatchesWithAdvisoryLock(pools.realtime, "433")).resolves.toBe(1);

    const remaining = await pools.realtime.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM realtime_projection_outbox_topics`,
    );
    expect(remaining.rows[0]?.count).toBe("0");
    const remainingHeads = await pools.realtime.query<{ count: string }>(
      `SELECT COUNT(*)::text AS count
       FROM realtime_projection_topic_heads`,
    );
    expect(remainingHeads.rows[0]?.count).toBe("0");
  });

  it("asks a page to load again once when a later patch was pruned before the newest one kept", async () => {
    const stores = [{ contextName: "discovery", db: pools.realtime }];
    const read = (cursor: Readonly<Record<string, string>>) =>
      readRealtimePatches(stores, ["listing:pruned"], cursor, 10, { pruneExpired: false });
    const record = (position: string, listingId: string, recordedAt: string, retentionMs?: number) =>
      recordRealtimeProjectionPatch(pools.realtime, {
        ...patchInput({ sourceGlobalPosition: position, patchKey: `listing:${listingId}`, listingId, recordedAt }),
        ...(retentionMs ? { retentionMs } : {}),
      });
    const recent = new Date(Date.now() - 60_000).toISOString();
    await record("1", "first", recent);
    await record("2", "kept", recent);
    await record("3", "pruned", "2020-01-01T00:00:00.000Z", 1);
    await expect(pruneExpiredRealtimePatchesWithAdvisoryLock(pools.realtime, "433")).resolves.toBe(1);

    const expired = await read({ discovery: "1" });
    expect(expired).toMatchObject({ expiredContexts: ["discovery"], cursor: { discovery: "3" } });
    await expect(read(expired.cursor)).resolves.toMatchObject({ expiredContexts: [], cursor: { discovery: "3" } });
    // A page that connects for the first time starts there as well.
    await expect(readRealtimeContextHeads(stores)).resolves.toEqual({ discovery: "3" });

    await record("4", "pruned", recent);
    const next = await read(expired.cursor);
    expect(next.expiredContexts).toEqual([]);
    expect(next.messages.map((message) => message.outboxId)).toEqual(["4"]);
  });

  it("holds the lock while it deletes", async () => {
    await recordRealtimeProjectionPatch(pools.realtime, {
      ...patchInput({
        sourceGlobalPosition: "1",
        patchKey: "listing:first",
        listingId: "first",
        recordedAt: "2020-01-01T00:00:00.000Z",
      }),
      retentionMs: 1,
    });
    await pools.realtime.query(`
      CREATE TABLE prune_locks (held integer NOT NULL);
      CREATE FUNCTION record_prune_locks() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO prune_locks
          SELECT COUNT(*) FROM pg_locks
          WHERE locktype = 'advisory' AND objid = 436 AND granted AND pid = pg_backend_pid();
        RETURN OLD;
      END $$;
      CREATE TRIGGER record_prune_locks BEFORE DELETE ON realtime_projection_outbox
        FOR EACH ROW EXECUTE FUNCTION record_prune_locks();`);

    await expect(pruneExpiredRealtimePatchesWithAdvisoryLock(pools.realtime, "436")).resolves.toBe(1);
    expect((await pools.realtime.query("SELECT held FROM prune_locks")).rows).toEqual([{ held: 1 }]);
    const left = await pools.realtime.query("SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND objid = 436");
    expect(left.rows).toEqual([]);
  });
  it("lets another connection prune straight away after a failed delete", async () => {
    await recordRealtimeProjectionPatch(pools.realtime, {
      ...patchInput({
        sourceGlobalPosition: "1",
        patchKey: "listing:first",
        listingId: "first",
        recordedAt: "2020-01-01T00:00:00.000Z",
      }),
      retentionMs: 1,
    });
    await pools.realtime.query(`
      CREATE FUNCTION refuse_first_prune() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('chase_sets.refuse_prune', true) = 'on' THEN
          RAISE EXCEPTION 'prune refused by test';
        END IF;
        RETURN OLD;
      END $$;
      CREATE TRIGGER refuse_first_prune BEFORE DELETE ON realtime_projection_outbox
        FOR EACH ROW EXECUTE FUNCTION refuse_first_prune();`);

    const failing = await pools.realtime.connect();
    const other = await pools.realtime.connect();
    try {
      await failing.query("SET chase_sets.refuse_prune = 'on'");
      await expect(pruneExpiredRealtimePatchesWithAdvisoryLock(failing, "434")).rejects.toThrow(
        "prune refused by test",
      );

      // PostgreSQL reports the error before it aborts the transaction and frees the lock. The next answer
      // on this connection comes after that.
      await failing.query("SELECT 1");
      // The failed connection stays open, as a pooled one does, while another one prunes.
      await expect(pruneExpiredRealtimePatchesWithAdvisoryLock(other, "434")).resolves.toBe(1);
    } finally {
      await failing.query("RESET chase_sets.refuse_prune").catch(() => undefined);
      failing.release();
      other.release();
    }
  });

  it("skips pruning while another transaction holds the lock", async () => {
    await recordRealtimeProjectionPatch(pools.realtime, {
      ...patchInput({
        sourceGlobalPosition: "1",
        patchKey: "listing:first",
        listingId: "first",
        recordedAt: "2020-01-01T00:00:00.000Z",
      }),
      retentionMs: 1,
    });
    const holder = await pools.realtime.connect();
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(435)");
      await expect(pruneExpiredRealtimePatchesWithAdvisoryLock(pools.realtime, "435")).resolves.toBe(0);
      await holder.query("COMMIT");
      await expect(pruneExpiredRealtimePatchesWithAdvisoryLock(pools.realtime, "435")).resolves.toBe(1);
    } finally {
      await cleanupOpenClient(holder, false);
    }
  });
});

describe("realtime stream limiter Postgres integration", () => {
  let pools: Readonly<Record<"streams", PgTransactionalPool>>;
  const limits = { connectionKey: "account:acc_1", maxActiveStreams: 1_000, maxActiveStreamsPerConnectionKey: 6 };

  beforeAll(async () => {
    if (!adminDatabaseUrl) {
      throw new Error("TEST_DATABASE_URL is required for platform-runtime realtime DB tests.");
    }

    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl, ["streams"], "platform_realtime");
    await ensureMultiContextTestDatabases(adminDatabaseUrl, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas(pools);
    await bootstrapPlatformControlPlane(pools.streams);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  const createLimiter = () => createPostgresRealtimeStreamLimiter({ pool: pools.streams });

  const counterSweep = platformControlRetentionSweeps.find(
    (sweep) => sweep.tableName === "platform_realtime_stream_counters",
  )!;

  it.each([
    ["and ends with the counters right", 40, false],
    ["also while unused counters are swept", 10, true],
  ])("holds both limits while streams open and close, %s", { timeout: 30_000 }, async (_, cycles, sweeping) => {
    const limiter = createLimiter();
    // The first opens all find these, and each takes the rows of four accounts.
    await pools.streams.query(
      `INSERT INTO platform_realtime_stream_leases (lease_id, connection_key, expires_at, acquired_at)
       SELECT 'expired:' || n, 'account:acc_' || n, now() - interval '1 second', now() - interval '31 seconds'
       FROM generate_series(0, 3) AS n`,
    );
    const tight = { maxActiveStreams: 5, maxActiveStreamsPerConnectionKey: 2 };
    const open = new Map<string, number>();
    const count = (connectionKey: string, change: number) => {
      open.set(connectionKey, (open.get(connectionKey) ?? 0) + change);
      expect(open.get(connectionKey)).toBeLessThanOrEqual(tight.maxActiveStreamsPerConnectionKey);
      expect([...open.values()].reduce((sum, streams) => sum + streams, 0)).toBeLessThanOrEqual(tight.maxActiveStreams);
    };

    // Without its age limit, so that it meets the rows these opens use.
    const sweep = { ...counterSweep, predicateSql: counterSweep.predicateSql.replace("'1 day'", "'0 days'") };
    let swept = 0;
    let busy = sweeping;
    const sweeper = (async () => {
      while (busy) {
        swept += await executeRetentionSweepBatch(pools.streams, sweep);
      }
    })();

    let admitted = 0;
    await Promise.all(
      Array.from({ length: 8 }, async (_, worker) => {
        for (let cycle = 0; cycle < cycles; cycle += 1) {
          const connectionKey = `account:acc_${(worker + cycle) % 4}`;
          const lease = await limiter.acquire({ ...tight, connectionKey });
          if (lease) {
            admitted += 1;
            count(connectionKey, 1);
            await new Promise((resolve) => setTimeout(resolve, 1));
            count(connectionKey, -1);
            await lease.release();
          }
        }
      }),
    ).finally(() => (busy = false));
    await sweeper;
    expect(admitted).toBeGreaterThan(0);
    expect(swept > 0).toBe(sweeping);

    const next = await limiter.acquire({ ...tight, connectionKey: "account:acc_0" });
    expect(next?.activeConnectionCount).toBe(1);
    // A row the sweep deleted stands for no stream, like a zero.
    const unused = { "connection:account:acc_1": 0, "connection:account:acc_2": 0, "connection:account:acc_3": 0 };
    expect({ ...unused, ...(await storedCounters()) }).toEqual({
      ...unused,
      global: 1,
      "connection:account:acc_0": 1,
    });
    await next?.release();
  });

  it("admits one of two opens at the limit that both wait for a counter the sweep is deleting", async () => {
    await pools.streams.query(
      `INSERT INTO platform_realtime_stream_counters (counter_key, active_count, updated_at)
       VALUES ('connection:account:acc_1', 0, now() - interval '2 days')`,
    );
    const sweeper = await pools.streams.connect();
    try {
      await sweeper.query("BEGIN");
      expect(await executeRetentionSweepBatch(sweeper, counterSweep)).toBe(1);
      const opening = Promise.all(
        Array.from({ length: 2 }, () => createLimiter().acquire({ ...limits, maxActiveStreamsPerConnectionKey: 1 })),
      );
      await vi.waitFor(async () => {
        const waiting = await pools.streams.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        );
        expect(waiting.rowCount).toBe(2);
      }, 10_000);
      await sweeper.query("COMMIT");

      const opened = (await opening).filter((lease) => lease !== null);
      expect(opened).toHaveLength(1);
      expect(await storedCounters()).toEqual({ global: 1, "connection:account:acc_1": 1 });
      await opened[0]?.release();
    } finally {
      await cleanupOpenClient(sweeper, false);
    }
  });

  it("admits an account whose stored counters are too high while it has no stream open", async () => {
    await pools.streams.query(
      `INSERT INTO platform_realtime_stream_counters (counter_key, active_count, updated_at)
       VALUES ('global', 1000, now()), ('connection:account:acc_1', 6, now())`,
    );

    const lease = await createLimiter().acquire(limits);
    expect(lease?.activeConnectionCount).toBe(1);
    await lease?.release();
  });

  it("holds both limits when streams open at the same time, and frees the place of an expired one", async () => {
    const limiter = createLimiter();
    const opened = await Promise.all(Array.from({ length: 12 }, () => limiter.acquire(limits)));
    const held = opened.filter((lease) => lease !== null);
    expect(held).toHaveLength(6);

    const other = { ...limits, connectionKey: "account:acc_2" };
    expect(await limiter.acquire({ ...other, maxActiveStreams: 6 })).toBeNull();

    await pools.streams.query(
      `UPDATE platform_realtime_stream_leases
       SET expires_at = now() - interval '1 second'
       WHERE lease_id = (SELECT MIN(lease_id) FROM platform_realtime_stream_leases)`,
    );
    const replacement = await limiter.acquire(limits);
    expect(replacement?.activeConnectionCount).toBe(6);
    expect(await limiter.acquire(limits)).toBeNull();

    await Promise.all([...held, replacement].map((lease) => lease?.release()));
  });

  // A process of the previous release reads the stored counters, during a rollout and after a rollback.
  const storedCounters = async () => {
    const stored = await pools.streams.query<{ counter_key: string; active_count: number }>(
      "SELECT counter_key, active_count FROM platform_realtime_stream_counters",
    );
    return Object.fromEntries(stored.rows.map((row) => [row.counter_key, row.active_count]));
  };

  it("lets the previous release admit a stream as soon as this one releases one at the limit", async () => {
    const limiter = createLimiter();
    const leases = await Promise.all(Array.from({ length: 6 }, () => limiter.acquire(limits)));
    expect(await acquireAsPreviousRelease(pools.streams, limits)).toBeNull();

    await leases[0]?.release();
    expect(await storedCounters()).toEqual({ global: 5, "connection:account:acc_1": 5 });
    const previous = await acquireAsPreviousRelease(pools.streams, { ...limits, maxActiveStreams: 6 });
    expect(previous).not.toBeNull();
    expect(await limiter.acquire(limits)).toBeNull();

    await previous?.release();
    await Promise.all(leases.map((lease) => lease?.release()));
    expect(await storedCounters()).toEqual({ global: 0, "connection:account:acc_1": 0 });
  });

  it("keeps the stored counters right when it removes another account's expired streams", async () => {
    const limiter = createLimiter();
    const other = { ...limits, connectionKey: "account:acc_2" };
    await Promise.all(Array.from({ length: 6 }, () => limiter.acquire(other)));
    const open = await limiter.acquire(limits);
    const expire = () =>
      pools.streams.query(
        "UPDATE platform_realtime_stream_leases SET expires_at = now() - interval '1 second' WHERE connection_key = $1",
        [other.connectionKey],
      );
    await expire();

    // An expired lease still counts for the previous release until something deletes it.
    await open?.release();
    expect(await storedCounters()).toMatchObject({ global: 6, "connection:account:acc_2": 6 });
    const previous = await acquireAsPreviousRelease(pools.streams, limits);
    expect(await storedCounters()).toMatchObject({ global: 1, "connection:account:acc_2": 0 });

    await Promise.all(Array.from({ length: 6 }, () => limiter.acquire(other)));
    await expire();
    const next = await limiter.acquire(limits);
    expect(await storedCounters()).toEqual({
      global: 2,
      "connection:account:acc_1": 2,
      "connection:account:acc_2": 0,
    });
    await Promise.all([previous?.release(), next?.release()]);
  });

  it("frees a stream's place even when the counters cannot be stored", async () => {
    const errors: unknown[] = [];
    const limiter = createPostgresRealtimeStreamLimiter({
      pool: pools.streams,
      onReleaseError: (error) => errors.push(error),
    });
    const lease = await limiter.acquire(limits);
    await pools.streams.query("ALTER TABLE platform_realtime_stream_counters RENAME TO counters_away");
    try {
      await lease?.release();
    } finally {
      await pools.streams.query("ALTER TABLE counters_away RENAME TO platform_realtime_stream_counters");
    }
    expect(errors).toEqual([expect.objectContaining({ code: "42P01" })]);
    const next = await limiter.acquire({ ...limits, maxActiveStreams: 1 });
    expect(next?.activeConnectionCount).toBe(1);
    await next?.release();
  });
});

/** The statements of the release before the leases became the count, as it sent them. */
async function acquireAsPreviousRelease(
  pool: PgTransactionalPool,
  request: Readonly<{ connectionKey: string; maxActiveStreams: number; maxActiveStreamsPerConnectionKey: number }>,
) {
  const leaseId = `previous:${Math.random().toString(36).slice(2)}`;
  const keys = ["global", `connection:${request.connectionKey}`] as const;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `WITH expired AS (
         DELETE FROM platform_realtime_stream_leases
         WHERE expires_at <= now()
         RETURNING connection_key
       ),
       expired_total AS (
         SELECT COUNT(*)::integer AS active_count
         FROM expired
       ),
       expired_by_key AS (
         SELECT 'connection:' || connection_key AS counter_key,
                COUNT(*)::integer AS active_count
         FROM expired
         GROUP BY connection_key
       ),
       decrement_global AS (
         UPDATE platform_realtime_stream_counters AS counter
         SET active_count = GREATEST(0, counter.active_count - expired_total.active_count),
             updated_at = now()
         FROM expired_total
         WHERE counter.counter_key = 'global'
           AND expired_total.active_count > 0
       )
       UPDATE platform_realtime_stream_counters AS counter
       SET active_count = GREATEST(0, counter.active_count - expired_by_key.active_count),
           updated_at = now()
       FROM expired_by_key
       WHERE counter.counter_key = expired_by_key.counter_key`,
    );
    await client.query(
      `INSERT INTO platform_realtime_stream_counters (counter_key, active_count, updated_at)
       VALUES ($1, 0, now()), ($2, 0, now())
       ON CONFLICT (counter_key) DO NOTHING`,
      keys,
    );
    const counts = await client.query<{ counter_key: string; active_count: number }>(
      `SELECT counter_key, active_count
       FROM platform_realtime_stream_counters
       WHERE counter_key = ANY($1::text[])
       ORDER BY counter_key
       FOR UPDATE`,
      [keys],
    );
    const count = (key: string) => counts.rows.find((row) => row.counter_key === key)?.active_count ?? 0;
    if (count(keys[0]) >= request.maxActiveStreams || count(keys[1]) >= request.maxActiveStreamsPerConnectionKey) {
      await client.query("ROLLBACK");
      return null;
    }
    await client.query(
      `INSERT INTO platform_realtime_stream_leases (lease_id, connection_key, expires_at, acquired_at)
       VALUES ($1, $2, now() + interval '30 seconds', now())`,
      [leaseId, request.connectionKey],
    );
    await client.query(
      `UPDATE platform_realtime_stream_counters
       SET active_count = active_count + 1,
           updated_at = now()
       WHERE counter_key = ANY($1::text[])`,
      [keys],
    );
    await client.query("COMMIT");
    return {
      activeConnectionCount: count(keys[0]) + 1,
      release: async () => {
        await pool.query(
          `WITH removed AS (
             DELETE FROM platform_realtime_stream_leases
             WHERE lease_id = $1
             RETURNING connection_key
           ),
           decrement_keys AS (
             SELECT 'global'::text AS counter_key
             FROM removed
             UNION ALL
             SELECT 'connection:' || connection_key
             FROM removed
           )
           UPDATE platform_realtime_stream_counters AS counter
           SET active_count = GREATEST(0, counter.active_count - 1),
               updated_at = now()
           WHERE counter.counter_key IN (SELECT counter_key FROM decrement_keys)`,
          [leaseId],
        );
      },
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function patchInput(
  input: Readonly<{
    sourceGlobalPosition: string;
    patchKey: string;
    listingId: string;
    recordedAt: string;
  }>,
): Parameters<typeof recordRealtimeProjectionPatch>[1] {
  return {
    sourceGlobalPosition: input.sourceGlobalPosition,
    projectionName: "discovery-market-projection",
    patchKey: input.patchKey,
    topics: [`listing:${input.listingId}`],
    recordedAt: input.recordedAt,
    retentionMs: 30 * 24 * 60 * 60 * 1000,
    patch: {
      kind: "projection.patch",
      context: "discovery",
      projection: "discovery-market-projection",
      topics: [`listing:${input.listingId}`],
      changes: [
        {
          op: "upsert",
          entity: "discovery.marketListing",
          id: input.listingId,
          value: { listing_id: input.listingId, status: "active" },
        },
      ],
    },
  };
}

async function hasSettledWithin(promise: Promise<unknown>, timeoutMs: number): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => {
      setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
}

async function cleanupOpenClient(client: PgPoolClient, released: boolean): Promise<void> {
  if (released) {
    return;
  }

  await client.query("ROLLBACK").catch(() => undefined);
  client.release();
}
