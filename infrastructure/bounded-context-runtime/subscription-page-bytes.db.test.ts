import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  defineBoundedContextModule,
  type BcApiEntry,
  type BcEventSubscription,
} from "@chase-sets/bounded-context-module";
import type { ProjectionRunContext } from "@chase-sets/event-core/projector";
import {
  EVENT_STORE_READ_PAGE_MAX_BYTES,
  createPostgresEventStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { bootstrapContextDatabase, createSubscriptionRunner, drainSubscriptionRunners } from "./index";
import { loadSubscriptionCheckpoint } from "./subscription-store";
import {
  closeMultiContextTestPools,
  createMultiContextTestDatabaseUrls,
  createMultiContextTestPools,
  ensureMultiContextTestDatabases,
  resetMultiContextTestSchemas,
} from "./test-support";

const adminDatabaseUrl = process.env.TEST_DATABASE_URL;
if (!adminDatabaseUrl && process.env.CI) {
  throw new Error("TEST_DATABASE_URL is required for database-backed tests in CI.");
}
const describeDb = adminDatabaseUrl ? describe : describe.skip;

type TestContextName = "source" | "target";
type TestServices = Readonly<{ pool: PgTransactionalPool }>;

const NO_API_ENTRIES: readonly BcApiEntry[] = [];
const contextModule = (contextName: TestContextName, schemaSql: string) =>
  defineBoundedContextModule<TestServices, PgTransactionalPool, Record<string, never>>({
    manifest: { contextName, apiBasePath: `/${contextName}`, streamPrefix: `${contextName}.` },
    schemaSql,
    createServices: (pool) => ({ pool }),
    buildApis: () => NO_API_ENTRIES,
  });

/** One of the event types that may be large. */
const LARGE = "checkout.session.reservations-recorded";
const LARGE_BYTES = 1024 * 1024 - 64;
/** Seventeen of them fill a page: sixteen are still short of its limit. */
const PAGE = Math.ceil(EVENT_STORE_READ_PAGE_MAX_BYTES / LARGE_BYTES);
const BATCH = 100;

const context: ProjectionRunContext = {
  ownerId: "page-bytes-test",
  fencingToken: "1",
  throwIfLeaseLost: () => undefined,
};

describeDb("subscription pages that end at their byte limit", () => {
  let pools: Readonly<Record<TestContextName, PgTransactionalPool>>;
  let refuse: string | null;

  beforeAll(async () => {
    const databaseUrls = createMultiContextTestDatabaseUrls(adminDatabaseUrl!, ["source", "target"], "page_bytes");
    await ensureMultiContextTestDatabases(adminDatabaseUrl!, databaseUrls);
    pools = createMultiContextTestPools(databaseUrls);
  });

  beforeEach(async () => {
    refuse = null;
    await resetMultiContextTestSchemas(pools);
    await bootstrapContextDatabase(contextModule("source", ""), pools.source);
    await bootstrapContextDatabase(
      contextModule(
        "target",
        "CREATE TABLE IF NOT EXISTS applied_events (place serial PRIMARY KEY, position bigint NOT NULL);",
      ),
      pools.target,
    );
  });

  afterAll(async () => {
    await closeMultiContextTestPools(pools);
  });

  async function append(streamId: string, eventType: string, bytes: number, count = 1): Promise<void> {
    const store = createPostgresEventStore({ pool: pools.source });
    for (let index = 0; index < count; index += 1) {
      await store.appendToStream({
        streamId,
        expectedVersion: "any",
        context: {
          tenantId: "tenant_test" as never,
          audit: { performedByUserId: "user_test" as never, forAccountId: "account_test" as never },
        },
        events: [{ eventType, payload: { text: "x".repeat(bytes) } }],
      });
    }
  }

  function createRunner() {
    const subscription: BcEventSubscription = {
      subscriptionName: "target.applied",
      sourceContextName: "source",
      projectionName: "applied",
      subscriptionVersion: 1,
      eventTypes: [LARGE],
      batchSize: BATCH,
      handlers: {
        [LARGE]: async (event, handlerContext) => {
          if (event.globalPosition === refuse) throw new Error("this event cannot be applied yet");
          await handlerContext!.db!.query("INSERT INTO applied_events (position) VALUES ($1)", [event.globalPosition]);
        },
      },
    };
    return createSubscriptionRunner("target", pools.target, pools.source, subscription);
  }

  const applied = async () =>
    (
      await pools.target.query<{ position: string }>("SELECT position::text FROM applied_events ORDER BY place")
    ).rows.map((row) => row.position);
  const upTo = (count: number) => Array.from({ length: count }, (_, index) => String(index + 1));

  it("goes on after a short page, passes only what it applied, and reaches the head once", async () => {
    await append("source.many", LARGE, LARGE_BYTES, 40);
    await append("source.other", "source.unrelated", 1, 3);
    const runner = createRunner();

    const passes = [];
    for (let pass = 0; pass < 4; pass += 1) {
      const { processed } = await runner.runOnce(context);
      passes.push([processed, await loadSubscriptionCheckpoint(pools.target, runner.checkpointKey)]);
      expect(await applied()).toEqual(upTo(Math.min(40, (pass + 1) * PAGE)));
    }

    expect(passes).toEqual([
      [PAGE, String(PAGE)],
      [PAGE, String(2 * PAGE)],
      [40 - 2 * PAGE, "43"],
      [0, "43"],
    ]);
  });

  it("applies every event again when the projection is rebuilt", async () => {
    await append("source.many", LARGE, LARGE_BYTES, 40);
    const runner = createRunner();
    await drainSubscriptionRunners([runner], context);
    expect(await applied()).toEqual(upTo(40));

    await pools.target.query("TRUNCATE applied_events RESTART IDENTITY");
    await runner.reset(context);
    await drainSubscriptionRunners([runner], context);

    expect(await applied()).toEqual(upTo(40));
    expect(await loadSubscriptionCheckpoint(pools.target, runner.checkpointKey)).toBe("40");
  });

  it("applies the whole rest of a blocked stream when it is tried again", async () => {
    await append("source.blocked", LARGE, LARGE_BYTES, 20);
    await append("source.free", LARGE, 1);
    const runner = createRunner();
    refuse = "1";
    await drainSubscriptionRunners([runner], context);
    expect(await applied()).toEqual(["21"]);

    refuse = null;
    await expect(runner.retryBlockedStream("source.blocked", context)).resolves.toMatchObject({
      state: "resolved",
      inspectedEvents: 20,
      appliedEvents: 20,
    });
    expect(await applied()).toEqual(["21", ...upTo(20)]);
    await drainSubscriptionRunners([runner], context);
    expect(await applied()).toHaveLength(21);
  });
});
