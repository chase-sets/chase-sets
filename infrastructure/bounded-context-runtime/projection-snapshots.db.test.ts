import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createAggregateCommandHandler,
  createPassthroughDomainEventCodec,
  type DomainEvent,
} from "@chase-sets/event-core";
import {
  createPostgresAggregateSnapshotStore,
  createPostgresEventStore,
  PgTransactionRolledBackError,
  withPgTransaction,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { bootstrapContextDatabase } from "./schema";
import {
  createProjectionAwarePool,
  runInProjectionDbContext,
  withProjectionTransaction,
} from "./projection-transactions";
import {
  closeMultiContextTestPools,
  createAccountUserTestRequestContext,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "./test-support";

const databaseUrl = process.env.TEST_DATABASE_URL;
if (!databaseUrl && process.env.CI) throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
const describeDb = databaseUrl ? describe : describe.skip;

type Incremented = DomainEvent<"counter.incremented", { by: number }>;
const streamId = "ordering.counter-1";
const context = createAccountUserTestRequestContext().context!;

describeDb("aggregate snapshots of commands run by a projection handler", () => {
  let pools: Readonly<Record<"ordering", PgTransactionalPool>>;
  const onSnapshotWriteFailed = vi.fn();

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(databaseUrl!, ["ordering"], "projection_snapshots");
    await ensureMultiContextTestDatabases(databaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
  });
  beforeEach(async () => {
    onSnapshotWriteFailed.mockReset();
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase({ contextName: "ordering", schemaSql: "" }, pools.ordering);
    await pools.ordering.query("CREATE TABLE handled (id text PRIMARY KEY)");
  });
  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  function createIncrement(db: PgTransactionalPool) {
    const { commandHandler } = createAggregateCommandHandler<number, { by: number }, Incremented>({
      eventStore: createPostgresEventStore({ pool: db }),
      codec: createPassthroughDomainEventCodec<Incremented>(),
      initialState: () => 0,
      evolve: (state, event) => state + event.data.by,
      decide: (_state, command) => [{ type: "counter.incremented", data: { by: command.by } }],
      snapshots: {
        store: createPostgresAggregateSnapshotStore<number>({ db }),
        schemaVersion: 1,
        everyNEvents: 1,
        onSnapshotWriteFailed,
      },
    });
    return (by: number) => commandHandler({ streamId, command: { by }, context });
  }

  const refuseSnapshots = () =>
    pools.ordering.query("ALTER TABLE event_store_aggregate_snapshots ADD CONSTRAINT refuse_snapshots CHECK (false)");
  const inHandler = (work: (db: PgTransactionalPool) => Promise<void>) =>
    withProjectionTransaction(pools.ordering, undefined, (client) =>
      runInProjectionDbContext(client, () => work(createProjectionAwarePool(pools.ordering))),
    );
  const eventCount = async () =>
    (await createPostgresEventStore({ pool: pools.ordering }).readStream({ streamId })).length;
  const snapshots = async () =>
    (
      await pools.ordering.query<{ stream_version: string; state: number }>(
        "SELECT stream_version::text, state FROM event_store_aggregate_snapshots",
      )
    ).rows;

  /** A state saved for the undone version 2 would keep the next command's own version 2 out. */
  const expectOnlyCommittedStateSaved = async () => {
    expect(await eventCount()).toBe(1);
    await createIncrement(pools.ordering)(5);
    await vi.waitFor(async () => expect(await snapshots()).toEqual([{ stream_version: "2", state: 15 }]));
  };

  it("lets the handler go on and commit when the snapshot is refused", async () => {
    await refuseSnapshots();

    await inHandler(async (db) => {
      await createIncrement(db)(1);
      await db.query("INSERT INTO handled (id) VALUES ('after-command')");
    });

    expect(await eventCount()).toBe(1);
    expect((await pools.ordering.query("SELECT id FROM handled")).rows).toEqual([{ id: "after-command" }]);
    await vi.waitFor(() =>
      expect(onSnapshotWriteFailed).toHaveBeenCalledWith(expect.objectContaining({ code: "23514" }), {
        streamId,
        streamVersion: 1,
      }),
    );
  });

  it("commits the command when the refused snapshot is the handler's last work", async () => {
    await refuseSnapshots();

    await inHandler(async (db) => {
      await createIncrement(db)(1);
    });

    expect(await eventCount()).toBe(1);
  });

  it("saves only the newest state of a stream, after the commit", async () => {
    await inHandler(async (db) => {
      const increment = createIncrement(db);
      await increment(1);
      await increment(2);
      expect((await db.query("SELECT 1 FROM event_store_aggregate_snapshots")).rows).toEqual([]);
    });

    await vi.waitFor(async () => expect(await snapshots()).toEqual([{ stream_version: "2", state: 3 }]));
    expect(onSnapshotWriteFailed).not.toHaveBeenCalled();
  });

  it.each(["the transaction", "a savepoint"])(
    "saves nothing for a command undone by rolling back %s",
    async (scope) => {
      await createIncrement(pools.ordering)(10);
      await inHandler(async (db) => {
        const client = await db.connect();
        await client.query("BEGIN");
        await createIncrement(db)(1);
        if (scope === "the transaction") throw new Error("handler failed");
        await client.query("ROLLBACK");
      }).catch((error: Error) => expect(error.message).toBe("handler failed"));

      await expectOnlyCommittedStateSaved();
    },
  );

  it("saves nothing when only an inner projection transaction finished", async () => {
    await createIncrement(pools.ordering)(10);
    await expect(
      inHandler(async (db) => {
        await withProjectionTransaction(db, undefined, (inner) =>
          runInProjectionDbContext(inner, () => createIncrement(db)(1)),
        );
        throw new Error("outer handler failed");
      }),
    ).rejects.toThrow("outer handler failed");

    await expectOnlyCommittedStateSaved();
  });

  it("saves nothing when ABORT undoes the whole transaction and the handler goes on", async () => {
    await createIncrement(pools.ordering)(10);
    await inHandler(async (db) => {
      await createIncrement(db)(1);
      await db.query("ABORT");
    });

    await expectOnlyCommittedStateSaved();
  });

  it("keeps the handler's command when only a nested transaction is refused at COMMIT", async () => {
    await createIncrement(pools.ordering)(10);
    await inHandler(async (db) => {
      await createIncrement(db)(1);
      await expect(
        withPgTransaction(db, async (client) => {
          await client.query("SELECT 1 / 0").catch(() => undefined);
        }),
      ).rejects.toBeInstanceOf(PgTransactionRolledBackError);
    });

    expect(await eventCount()).toBe(2);
    await createIncrement(pools.ordering)(5);
    await vi.waitFor(async () => expect(await snapshots()).toEqual([{ stream_version: "3", state: 16 }]));
  });

  it("runs one save per stream at a time, also after the commits of successive handlers", async () => {
    await createIncrement(pools.ordering)(1);
    await vi.waitFor(async () => expect(await snapshots()).toHaveLength(1));
    const increment = createIncrement(createProjectionAwarePool(pools.ordering));
    const handle = (by: number) => inHandler(async () => void (await increment(by)));
    // Work that a rollback drops must not count as a running save.
    await inHandler(async () => {
      await increment(100);
      throw new Error("handler failed");
    }).catch((error: Error) => expect(error.message).toBe("handler failed"));

    const query = vi.spyOn(pools.ordering, "query");
    const saves = () => query.mock.calls.filter(([sql]) => sql.includes("INSERT INTO event_store_aggregate_snapshots"));
    const blocker = await pools.ordering.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT 1 FROM event_store_aggregate_snapshots FOR UPDATE");
      for (const by of [2, 3, 4]) await handle(by);
      expect(saves()).toHaveLength(1);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await Promise.allSettled(query.mock.results.map((result) => result.value));
      query.mockRestore();
    }

    await vi.waitFor(async () => expect(await snapshots()).toEqual([{ stream_version: "2", state: 3 }]));
    await handle(5);
    await vi.waitFor(async () => expect(await snapshots()).toEqual([{ stream_version: "5", state: 15 }]));
    expect(onSnapshotWriteFailed).not.toHaveBeenCalled();
  });

  it("refuses the handler and saves nothing when COMMIT ends an already failed transaction", async () => {
    await createIncrement(pools.ordering)(10);
    await expect(
      inHandler(async (db) => {
        await createIncrement(db)(1);
        await db.query("SELECT 1 / 0").catch(() => undefined);
      }),
    ).rejects.toBeInstanceOf(PgTransactionRolledBackError);

    await expectOnlyCommittedStateSaved();
  });
});
