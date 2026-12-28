import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineBoundedContextModule, type BcApiEntry } from "@chase-sets/bounded-context-module";
import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import {
  createPgPool,
  createPostgresEventStore,
  type PgPoolClient,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { waitForProjectionFreshness } from "./api-mounts";
import { HANDLED_EVENT_SCAN_MAX_POSITIONS } from "./handled-event-waits";
import { bootstrapContextDatabase } from "./schema";
import {
  closeMultiContextTestPools,
  createAccountUserTestRequestContext,
  createMountedContextTestRuntime,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "./test-support";
import { drainContextRuntime, syncContextProjectionGroups } from "./index";

const NO_API_ENTRIES: readonly BcApiEntry[] = [];
const ITEM = "shop.item-recorded";
const NOTE = "shop.note-recorded";
const AUDIT = "shop.audit-recorded";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

let failItems = false;

const shopModule = defineBoundedContextModule({
  manifest: {
    contextName: "shop",
    apiBasePath: "/api/shop",
    streamPrefix: "shop.",
    projectionGroups: ["shop.items", "shop.notes"].map((projectionName) => ({
      projectionName,
      sourceContextNames: ["shop"],
      ownedTables: [],
      resetStrategy: "truncate-owned-tables" as const,
    })),
  },
  schemaSql: "",
  createServices: () => ({
    projectors: [
      createProjectionHandlerSet({
        projectionName: "shop.items",
        streamPrefixes: ["shop.item-"],
        handlers: {
          [ITEM]: async () => {
            if (failItems) throw new Error("the item handler failed");
          },
        },
      }),
      createProjectionHandlerSet({ projectionName: "shop.notes", handlers: { [NOTE]: async () => undefined } }),
    ],
  }),
  buildApis: () => NO_API_ENTRIES,
  projectionHandlerSets: (services) => services.projectors,
});

const deskSubscription = {
  sourceContextName: "shop",
  projectionName: "desk.items",
  subscriptionVersion: 1,
  eventTypes: [ITEM],
  streamPrefixes: ["shop."],
};
const deskModule = defineBoundedContextModule({
  manifest: {
    contextName: "desk",
    apiBasePath: "/api/desk",
    streamPrefix: "desk.",
    eventSubscriptions: [{ ...deskSubscription, projectionHandlerSetNames: ["desk.items"] }],
    projectionGroups: [
      {
        projectionName: "desk.items",
        sourceContextNames: ["shop"],
        ownedTables: [],
        resetStrategy: "truncate-owned-tables",
      },
    ],
  },
  schemaSql: "",
  createServices: () => ({}),
  buildApis: () => NO_API_ENTRIES,
  buildSubscriptions: () => [
    { ...deskSubscription, subscriptionName: "desk.items", handlers: { [ITEM]: async () => undefined } },
  ],
});

type Pools = Readonly<Record<"shop" | "desk", PgTransactionalPool>>;

describeDb("waits for handled events only", () => {
  let urls: Readonly<Record<"shop" | "desk", string>>;
  let pools: Pools;
  /** One connection each, as several API pools have: a second one taken while the first is held never comes. */
  let single: Pools;
  let runtime: ReturnType<typeof createRuntime>;

  beforeAll(async () => {
    urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["shop", "desk"], "handled_event_waits");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pools = createMultiContextTestPools(urls);
    const options = { max: 1, connectionTimeoutMillis: 5_000 };
    single = { shop: createPgPool(urls.shop, options), desk: createPgPool(urls.desk, options) };
  });

  beforeEach(async () => {
    failItems = false;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(shopModule, pools.shop);
    await bootstrapContextDatabase(deskModule, pools.desk);
    runtime = createRuntime(single);
    for (const contextName of ["shop", "desk"]) await syncContextProjectionGroups(runtime, contextName);
    await append("shop.note-first", [NOTE]);
    await append("shop.item-first", [ITEM]);
    await drainContextRuntime(runtime);
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
    await closeMultiContextTestPools(single);
  });

  it("is fresh at once, and wakes nothing, for a projection that handles nothing of the write", async () => {
    const [note] = await append("shop.note-second", [NOTE]);
    const requestWake = vi.fn(async () => 1);
    const gateway = { requestWake, waitForReadiness: async () => "timeout" as const };

    await expect(read("shop.items", note!, { workSignalGateway: gateway })).resolves.toEqual({
      wakeRequestCount: 0,
      workSignalErrorPresent: false,
      handledEventWaits: { skipped: 1, keptCheckpointRule: 0, queryFailed: false },
    });
    expect(requestWake).not.toHaveBeenCalled();
    await expect(read("shop.items", note!, { handledEventsOnly: false })).rejects.toMatchObject(behind(note!));
    await expect(read("shop.notes", note!)).rejects.toMatchObject(behind(note!));
  });

  it("waits for an earlier event the projection handles, and no further", async () => {
    const [item] = await append("shop.item-second", [ITEM]);
    const [note] = await append("shop.note-second", [NOTE]);

    await expect(read("shop.items", note!)).rejects.toMatchObject(behind(item!));
    let polls = 0;
    await expect(
      read("shop.items", note!, {
        timeoutMs: 5_000,
        workSignalGateway: {
          requestWake: async ({ requests }) => {
            expect(requests).toEqual([expect.objectContaining({ requiredPosition: item })]);
            return 1;
          },
          waitForReadiness: async () => {
            polls += 1;
            // The checkpoint reaches the item and stops short of the note.
            await moveCheckpoint("shop.items", item!);
            return "notified";
          },
        },
      }),
    ).resolves.toMatchObject({ handledEventWaits: { skipped: 0, keptCheckpointRule: 0 } });
    expect(polls).toBe(1);
  });

  it("looks past a handled type on a stream the projection does not read", async () => {
    const [elsewhere] = await append("shop.basket-second", [ITEM]);
    await expect(read("shop.items", elsewhere!)).resolves.toMatchObject({ handledEventWaits: { skipped: 1 } });
    await expect(read("desk.items", elsewhere!)).rejects.toMatchObject(behind(elsewhere!));
  });

  it("finds every type of one write that appended several", async () => {
    const positions = await append("shop.item-second", [ITEM, NOTE, ITEM, AUDIT]);
    await expect(read("shop.items", positions[3]!)).rejects.toMatchObject(behind(positions[2]!));
    await expect(read("shop.notes", positions[3]!)).rejects.toMatchObject(behind(positions[1]!));
    await runnerOf("shop.items").runOnce();
    await expect(read("shop.items", positions[3]!)).resolves.toBeDefined();
    await expect(read("shop.notes", positions[3]!)).rejects.toMatchObject(behind(positions[1]!));
  });

  it("asks another context's own store what its subscription still has to apply", async () => {
    const [note] = await append("shop.note-second", [NOTE]);
    await expect(read("desk.items", note!)).resolves.toMatchObject({ handledEventWaits: { skipped: 1 } });
    const [item] = await append("shop.item-second", [ITEM]);
    await append("shop.note-third", [NOTE]);
    await expect(read("desk.items", item!)).rejects.toMatchObject(behind(item!));
  });

  it("asks each database once for a whole context", async () => {
    const [note] = await append("shop.note-second", [NOTE]);
    const asked = vi.spyOn(single.shop, "query");
    try {
      await expect(read(null, note!)).rejects.toMatchObject({
        details: {
          pending: [expect.objectContaining({ projectionName: "shop.notes" })],
          handledEventWaits: { skipped: 1, keptCheckpointRule: 0, queryFailed: false },
        },
      });
      const texts = asked.mock.calls.map(([text]) => String(text));
      const limited = texts.filter((text) => text.startsWith("SET LOCAL statement_timeout = 250; "));
      expect(limited).toEqual([
        expect.stringContaining("FROM (VALUES ("),
        expect.stringContaining("pg_advisory_xact_lock("),
        expect.stringContaining("FROM event_store_events WHERE"),
      ]);
      expect(texts.filter((text) => text.includes("pg_advisory_xact_lock"))).toHaveLength(1);
    } finally {
      asked.mockRestore();
    }
  });

  it.each([
    ["its rows need recovery", "DELETE FROM event_projection_recovery_markers"],
    ["its rows were lost", "UPDATE event_projection_recovery_markers SET last_global_position = 0"],
    ["another revision is stored", "UPDATE event_projection_group_revisions SET projection_revision = 2"],
    ["no revision is stored", "DELETE FROM event_projection_group_revisions"],
    [
      "a rebuild is open",
      "UPDATE event_projection_group_generations SET state = 'rebuilding', rebuilding_generation = active_generation + 1",
    ],
    ["no generation is stored", "DELETE FROM event_projection_group_generations"],
  ])("keeps the checkpoint rule when %s", async (_why, sql) => {
    const [note] = await append("shop.note-second", [NOTE]);
    await pools.shop.query(sql);
    await expect(read("shop.items", note!)).rejects.toMatchObject({
      details: {
        ...behind(note!).details,
        handledEventWaits: { skipped: 0, keptCheckpointRule: 1, queryFailed: false },
      },
    });
  });

  it.each([
    ["one of its streams is blocked", "event_projection_poison_events"],
    ["one of its events failed", "event_projection_blocked_streams"],
  ])("keeps the checkpoint rule while %s", async (_why, settled) => {
    await append("shop.item-poisoned", [ITEM]);
    failItems = true;
    await runnerOf("shop.items").runOnce();
    // Either of the two is enough.
    const { rowCount } = await pools.shop.query(`UPDATE ${settled} SET state = 'resolved' WHERE state = 'blocked'`);
    expect(rowCount).toBe(1);
    const [note] = await append("shop.note-second", [NOTE]);
    await expect(read("shop.items", note!)).rejects.toMatchObject({
      details: { ...behind(note!).details, handledEventWaits: { keptCheckpointRule: 1 } },
    });
  });

  it("returns to the checkpoint rule when the checkpoint is reset during the wait", async () => {
    const [item] = await append("shop.item-second", [ITEM]);
    const [note] = await append("shop.note-second", [NOTE]);
    await expect(
      read("shop.items", note!, {
        timeoutMs: 200,
        workSignalGateway: {
          requestWake: async () => 1,
          waitForReadiness: async () => {
            await moveCheckpoint("shop.items", "1");
            return "notified";
          },
        },
      }),
    ).rejects.toMatchObject(behind(note!));
    expect(BigInt(item!)).toBeLessThan(BigInt(note!));
  });

  it("scans no further back than its limit", async () => {
    const many = Number(HANDLED_EVENT_SCAN_MAX_POSITIONS);
    const positions = await append(
      "shop.note-many",
      Array.from({ length: many + 1 }, () => NOTE),
    );
    await expect(read("shop.items", positions[many - 1]!)).resolves.toMatchObject({
      handledEventWaits: { skipped: 1 },
    });
    await expect(read("shop.items", positions[many]!)).rejects.toMatchObject({
      details: {
        ...behind(positions[many]!).details,
        handledEventWaits: { keptCheckpointRule: 1, queryFailed: false },
      },
    });
  });

  it("ends a slow scan at its time limit, keeps the checkpoint rule and leaves no limit behind", async () => {
    const [note] = await append("shop.note-second", [NOTE]);
    const query = single.shop.query.bind(single.shop);
    // Left alone, it would answer, and the query would not count as failed.
    const slow = "; SELECT '1' AS position, 'none' AS event_type, 'none' AS stream_id FROM pg_sleep(20)";
    const slowed = vi
      .spyOn(single.shop, "query")
      .mockImplementation(((text: string, values?: readonly unknown[]) =>
        query(text.includes("FROM event_store_events WHERE") ? text.replace(/;.*$/su, slow) : text, values)) as never);
    try {
      await expect(read("shop.items", note!)).rejects.toMatchObject({
        details: { ...behind(note!).details, handledEventWaits: { keptCheckpointRule: 1, queryFailed: true } },
      });
    } finally {
      slowed.mockRestore();
    }
    const { rows } = await single.shop.query<{ statement_timeout: string }>("SHOW statement_timeout");
    const { rows: usual } = await pools.shop.query<{ statement_timeout: string }>("SHOW statement_timeout");
    expect(rows).toEqual(usual);
  });

  it("keeps the checkpoint rule when the checkpoints stay locked, and leaves no limit behind", async () => {
    const [note] = await append("shop.note-second", [NOTE]);
    const session = "SELECT pg_backend_pid() AS pid, current_setting('statement_timeout') AS statement_timeout";
    const { rows: before } = await single.shop.query(session);
    await expect(read("shop.items", note!)).resolves.toMatchObject({ handledEventWaits: { skipped: 1 } });
    // The one connection of the pool has carried both limits by now.
    expect((await single.shop.query(session)).rows).toEqual(before);
    const query = single.shop.query.bind(single.shop);
    const holder = await pools.shop.connect();
    let deadline: ReturnType<typeof setTimeout> | undefined;
    // The wait has read the checkpoint by then, and asks for its health next. The lock is let go only
    // after the answer, or long after the limit: then the query would have succeeded.
    const locked = vi.spyOn(single.shop, "query").mockImplementation((async (text: string, values?: unknown[]) => {
      if (text.includes("FROM (VALUES (")) {
        await holder.query("BEGIN");
        await holder.query("LOCK TABLE event_subscription_checkpoints IN ACCESS EXCLUSIVE MODE");
        deadline = setTimeout(() => void holder.query("ROLLBACK"), 10_000);
      }
      return query(text, values);
    }) as never);
    try {
      await expect(read("shop.items", note!)).rejects.toMatchObject({
        details: {
          ...behind(note!).details,
          handledEventWaits: { skipped: 0, keptCheckpointRule: 1, queryFailed: true },
        },
      });
      // The pool replaces a connection whose query failed.
      const { rows: after } = await query<{ statement_timeout: string }>(session);
      expect(after[0]!.statement_timeout).toBe(before[0]!.statement_timeout);
    } finally {
      locked.mockRestore();
      clearTimeout(deadline);
      await holder.query("ROLLBACK");
      holder.release();
    }
    await expect(read("shop.items", note!)).resolves.toMatchObject({ handledEventWaits: { skipped: 1 } });
  });

  it("never takes a write still being committed below the receipt for one that is not there", async () => {
    let commit = () => undefined as void;
    const released = new Promise<void>((resolve) => (commit = resolve));
    let reached = () => undefined as void;
    const appended = new Promise<void>((resolve) => (reached = resolve));
    const slow = append("shop.item-slow", [ITEM], holdCommit(pools.shop, reached, released));
    await appended;
    const [note] = await append("shop.note-second", [NOTE]);

    const during = read("shop.items", note!, { timeoutMs: 0 }).then(
      () => "fresh",
      () => "behind",
    );
    const early = await Promise.race([during, new Promise((resolve) => setTimeout(resolve, 1_000, "held"))]);
    expect(early).not.toBe("fresh");
    commit();
    const [item] = await slow;
    expect(BigInt(item!)).toBeLessThan(BigInt(note!));
    expect(await during).toBe("behind");
    await expect(read("shop.items", note!)).rejects.toMatchObject(behind(item!));
  });

  describe("turned off", () => {
    const byCheckpoint = { handledEventsOnly: false, pollIntervalMs: 5 };

    it("asks the source nothing, so others can save while a read waits and an earlier save is open", async () => {
      const [note] = await append("shop.note-second", [NOTE]);
      let commit = () => undefined as void;
      const released = new Promise<void>((resolve) => (commit = resolve));
      let reached = () => undefined as void;
      const appended = new Promise<void>((resolve) => (reached = resolve));
      const slow = append("shop.note-slow", [NOTE], holdCommit(pools.shop, reached, released));
      await appended;

      const asked = vi.spyOn(single.shop, "query");
      try {
        const waited = read("desk.items", note!, { ...byCheckpoint, timeoutMs: 1_000 }).catch((error) => error);
        await new Promise((resolve) => setTimeout(resolve, 200));
        const other = append("shop.note-third", [NOTE]).then(() => "saved");
        const outcome = await Promise.race([other, new Promise((resolve) => setTimeout(resolve, 2_000, "held up"))]);
        commit();
        await Promise.all([slow, other]);
        expect(outcome).toBe("saved");
        expect(await waited).toMatchObject(behind(note!));
        expect(asked).not.toHaveBeenCalled();
      } finally {
        commit();
        asked.mockRestore();
      }
    });

    it("asks the source once where its events end before it wakes the workers, and names nothing later", async () => {
      const [note] = await append("shop.note-second", [NOTE]);
      for (const position of [note!, String(BigInt(note!) + 5n)]) {
        const requestWake = vi.fn(async () => 1);
        const asked = vi.spyOn(single.shop, "query");
        try {
          await expect(
            read("desk.items", position, { ...byCheckpoint, timeoutMs: 200, workSignalGateway: { requestWake } }),
          ).rejects.toMatchObject(behind(position));
          expect(requestWake.mock.calls).toEqual([
            [expect.objectContaining({ requests: [expect.objectContaining({ requiredPosition: note })] })],
          ]);
          expect(asked.mock.calls.map(([text]) => String(text))).toEqual([
            expect.not.stringContaining("pg_advisory_xact_lock"),
          ]);
        } finally {
          asked.mockRestore();
        }
      }
    });
  });

  async function append(streamId: string, eventTypes: readonly string[], pool: PgTransactionalPool = pools.shop) {
    const events = await createPostgresEventStore({ pool }).appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context: createAccountUserTestRequestContext().context!,
      events: eventTypes.map((eventType) => ({ eventType, payload: {} })),
    });
    return events.map((event) => event.globalPosition);
  }

  function runnerOf(projectionName: string) {
    return runtime.subscriptionRunners.find((runner) => runner.projectionName === projectionName)!;
  }

  async function moveCheckpoint(projectionName: string, position: string) {
    await pools.shop.query(
      "UPDATE event_subscription_checkpoints SET last_global_position = $2::bigint WHERE checkpoint_key = $1",
      [runnerOf(projectionName).checkpointKey, position],
    );
    await pools.shop.query(
      "UPDATE event_projection_recovery_markers SET last_global_position = $2::bigint WHERE projection_key = $1",
      [runnerOf(projectionName).checkpointKey, position],
    );
  }

  function read(
    projectionName: string | null,
    position: string,
    options: Partial<Parameters<typeof waitForProjectionFreshness>[0]> = {},
  ) {
    const targetContextName = projectionName?.split(".")[0] ?? "shop";
    return waitForProjectionFreshness({
      projectionGroups: runtime.projectionGroups,
      targetContextNames: [targetContextName],
      ...(projectionName ? { dependencies: [{ targetContextName, projectionName }] } : {}),
      receipt: {
        observedAtMs: Date.now(),
        sources: [{ sourceContextName: "shop", maxGlobalPosition: position, eventIds: ["evt_written"] }],
      },
      timeoutMs: 0,
      pollIntervalMs: 1,
      handledEventsOnly: true,
      ...options,
    });
  }
});

function createRuntime(pools: Pools) {
  return createMountedContextTestRuntime([
    { contextName: "shop", module: shopModule, pool: pools.shop, ports: {} },
    { contextName: "desk", module: deskModule, pool: pools.desk, ports: {} },
  ]);
}

function behind(position: string) {
  return {
    name: "ProjectionFreshnessTimeoutError",
    details: { pending: [expect.objectContaining({ requiredGlobalPosition: position })] },
  };
}

/** Stops an append between its insert and its commit, holding the positions it was given. */
function holdCommit(pool: PgTransactionalPool, reached: () => void, released: Promise<void>): PgTransactionalPool {
  return {
    query: pool.query.bind(pool),
    idleInTransactionSessionTimeoutMillis: pool.idleInTransactionSessionTimeoutMillis,
    connect: async () => {
      const client = await pool.connect();
      const query = client.query.bind(client) as PgPoolClient["query"];
      return {
        query: async (text: string, values?: readonly unknown[]) => {
          if (text === "COMMIT") {
            reached();
            await released;
          }
          return query(text, values);
        },
        release: client.release.bind(client),
      } as PgPoolClient;
    },
  };
}
