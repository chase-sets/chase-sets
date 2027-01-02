import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { defineBoundedContextModule, type BcApiEntry } from "@chase-sets/bounded-context-module";
import type { StoredEvent } from "@chase-sets/event-core";
import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { ProjectionFreshnessTimeoutError, waitForProjectionFreshness } from "./api-mounts";
import { bootstrapContextDatabase } from "./schema";
import {
  closeMultiContextTestPools,
  createMountedContextTestRuntime,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "./test-support";

const NO_API_ENTRIES: readonly BcApiEntry[] = [];

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

/** A page with more events than this is applied one event at a time, each in its own transaction. */
const CHECKPOINT_BATCH = 3;
/** The run waits in this item's handler, before it moves its checkpoint. */
const HELD_ITEM = "held";
let held: Readonly<{ reached: () => void; release: Promise<void> }>;

const itemsModule = (inlineApply: boolean) =>
  defineBoundedContextModule({
    manifest: {
      contextName: "items",
      apiBasePath: "/api/items",
      streamPrefix: "items.",
      projectionGroups: [
        {
          projectionName: "items.pages",
          sourceContextNames: ["items"],
          ownedTables: ["item_pages"],
          resetStrategy: "truncate-owned-tables",
        },
      ],
    },
    schemaSql: "CREATE TABLE IF NOT EXISTS item_pages (item_id text PRIMARY KEY);",
    createServices: () => ({
      projectors: [
        createProjectionHandlerSet({
          projectionName: "items.pages",
          inlineApply,
          checkpointBatchSize: CHECKPOINT_BATCH,
          handlers: {
            "items.item-recorded": async (event, context) => {
              const itemId = String(event.data.itemId);
              if (itemId === HELD_ITEM) {
                held.reached();
                await held.release;
              }
              if (!context?.db) throw new Error("projection db is required");
              await context.db.query("INSERT INTO item_pages (item_id) VALUES ($1)", [itemId]);
            },
          },
        }),
      ],
    }),
    buildApis: () => NO_API_ENTRIES,
    projectionHandlerSets: (services) => services.projectors,
  });

describeDb("freshness of applied events while the checkpoint is behind", () => {
  let pool: PgTransactionalPool;

  beforeAll(async () => {
    const urls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["items"], "applied_receipt_freshness");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, urls);
    pool = createMultiContextTestPools(urls).items;
  });

  beforeEach(async () => {
    await resetMultiContextTestSchemas({ items: pool });
    await bootstrapContextDatabase(itemsModule(true), pool);
  });

  afterAll(async () => {
    await closeMultiContextTestPools({ items: pool });
  });

  /** Applies the events, and calls `then` while the run that did it has not moved its checkpoint yet. */
  async function whileApplied(
    eventTypes: readonly string[],
    then: (
      input: Readonly<{ events: readonly StoredEvent[]; runtime: Runtime; checkpointKey: string }>,
    ) => Promise<void>,
    inlineApply = true,
  ) {
    const runtime = createRuntime(pool, inlineApply);
    const runner = runtime.subscriptionRunners[0]!;
    const events = await append(
      pool,
      "items.item-applied",
      eventTypes.map((eventType, index) => ({ eventType, payload: { itemId: `item-${index}` } })),
    );
    await append(
      pool,
      "items.item-held",
      [HELD_ITEM, "later-1", "later-2"].map((itemId) => ({ eventType: "items.item-recorded", payload: { itemId } })),
    );
    let release: () => void = () => undefined;
    const reached = new Promise<void>((resolve) => {
      held = { reached: resolve, release: new Promise<void>((open) => (release = open)) };
    });
    const run = runner.runOnce();
    try {
      await Promise.race([reached, run.then(() => Promise.reject(new Error("the run did not stop at the held item")))]);
      await expect(runner.refreshStatus()).resolves.toMatchObject({ lastGlobalPosition: "0" });
      await then({ events, runtime, checkpointKey: runner.checkpointKey });
    } finally {
      release();
      await run;
    }
  }

  it("is fresh once the worker has applied the event", async () => {
    await whileApplied(["items.item-recorded"], async ({ events, runtime }) => {
      await expect(read(runtime, events)).resolves.toEqual({});
    });
  });

  it("waits for the checkpoint where the projection does not declare inlineApply", async () => {
    await whileApplied(
      ["items.item-recorded"],
      async ({ events, runtime }) => {
        await expect(read(runtime, events)).rejects.toBeInstanceOf(ProjectionFreshnessTimeoutError);
      },
      false,
    );
  });

  it("ignores events of the write that the projection does not handle", async () => {
    await whileApplied(["items.item-recorded", "items.audit-recorded"], async ({ events, runtime }) => {
      await expect(read(runtime, events)).resolves.toEqual({});
    });
  });

  it("is not fresh while the event's stream is blocked", async () => {
    await whileApplied(["items.item-recorded"], async ({ events: [event], runtime, checkpointKey }) => {
      await pool.query(
        `INSERT INTO event_projection_blocked_streams (
           projection_key, stream_id, first_blocked_global_position, first_blocked_stream_version,
           last_seen_global_position, deferred_event_count, state, updated_at
         ) VALUES ($1, $2, $3::bigint, 1, $3::bigint, 0, 'blocked', now())`,
        [checkpointKey, event!.streamId, event!.globalPosition],
      );
      await expect(read(runtime, [event!])).rejects.toBeInstanceOf(ProjectionFreshnessTimeoutError);
    });
  });

  it("is not fresh while the event has an active poison record", async () => {
    await whileApplied(["items.item-recorded"], async ({ events: [event], runtime, checkpointKey }) => {
      await pool.query(
        `INSERT INTO event_projection_poison_events (
           projection_key, event_id, projection_name, projection_kind,
           target_context_name, source_context_name, projection_revision, subscription_version,
           stream_id, stream_version, event_type, global_position, failure_kind,
           error_message, error_stack, state, retry_count, first_seen_at, last_seen_at, resolved_at
         ) VALUES (
           $1, $2, 'items.pages', 'subscription',
           'items', 'items', 1, 1,
           $3, 1, 'items.item-recorded', $4::bigint, 'poison',
           'test poison', NULL, 'blocked', 0, now(), now(), NULL
         )`,
        [checkpointKey, String(event!.eventId), event!.streamId, event!.globalPosition],
      );
      await expect(read(runtime, [event!])).rejects.toBeInstanceOf(ProjectionFreshnessTimeoutError);
    });
  });

  it("does not let an unknown event id bypass the checkpoint", async () => {
    await whileApplied(["items.item-recorded"], async ({ events, runtime }) => {
      await expect(read(runtime, events, ["evt_unknown"])).rejects.toBeInstanceOf(ProjectionFreshnessTimeoutError);
    });
  });
});

type Runtime = ReturnType<typeof createRuntime>;

function createRuntime(pool: PgTransactionalPool, inlineApply: boolean) {
  return createMountedContextTestRuntime([{ contextName: "items", module: itemsModule(inlineApply), pool, ports: {} }]);
}

function append(
  pool: PgTransactionalPool,
  streamId: string,
  events: readonly Readonly<{ eventType: string; payload: Readonly<{ itemId: string }> }>[],
): Promise<readonly StoredEvent[]> {
  return createPostgresEventStore({ pool }).appendToStream({
    streamId,
    expectedVersion: "no_stream",
    context: {
      tenantId: "tnt_test" as StoredEvent["tenantId"],
      audit: {
        performedByUserId: "usr_test" as StoredEvent["performedByUserId"],
        forAccountId: "acc_test" as StoredEvent["forAccountId"],
      },
    },
    events,
  });
}

/** A read that names the events of a write and does not wait. */
function read(
  runtime: Runtime,
  events: readonly StoredEvent[],
  eventIds = events.map((event) => String(event.eventId)),
) {
  return waitForProjectionFreshness({
    projectionGroups: runtime.projectionGroups,
    targetContextNames: ["items"],
    receipt: {
      observedAtMs: Date.now(),
      sources: [{ sourceContextName: "items", maxGlobalPosition: events.at(-1)!.globalPosition, eventIds }],
    },
    timeoutMs: 0,
  });
}
