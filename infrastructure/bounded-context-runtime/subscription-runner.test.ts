import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import ts from "@chase-sets/typescript-compiler-api";
import type { ProjectorHandlerContext } from "@chase-sets/event-core/projector";
import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import {
  buildEventSubscriptionsFromManifest,
  type BcApiModule,
  type BcEventReactionDeclaration,
} from "@chase-sets/bounded-context-module";
import {
  createEventCoreMock,
  createEventCorePostgresMock,
  createMockPool,
  createStoredEvent,
  getApplicationAgeStore,
  getApplicationStatusStore,
  getBlockedStreamStore,
  getCheckpointStore,
  getCheckpointWriteCountStore,
  getPoisonEventStore,
  getReadAllCalls,
  resetMockPoolState,
  sourceEventsByPool,
  sourceHeadByPool,
} from "./index-test-harness";

type ReadStreamCall = Readonly<{ streamId: string; fromVersion: number; limit: number }>;

const readStreamCallsByPool = vi.hoisted(() => new Map<object, ReadStreamCall[]>());
const transactionStreamReads = vi.hoisted((): { client: object; input: ReadStreamCall }[] => []);
const ignoreReadStreamLimitByPool = vi.hoisted(() => new Set<object>());
const afterReadAllByPool = vi.hoisted(() => new Map<object, () => Promise<void>>());
const alterHistoryByPool = vi.hoisted(
  () => new Map<object, (events: ReturnType<typeof createStoredEvent>[]) => ReturnType<typeof createStoredEvent>[]>(),
);

function createPassBarrier() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    wait: async () => {
      enter();
      await released;
    },
  };
}

vi.mock("@chase-sets/event-core", async (importOriginal) => {
  const { getEventCommitMetadata, runWithEventCommitMetadata } =
    await importOriginal<typeof import("@chase-sets/event-core")>();
  return { ...createEventCoreMock(), getEventCommitMetadata, runWithEventCommitMetadata };
});
vi.mock("@chase-sets/event-core-postgres", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@chase-sets/event-core-postgres")>();
  const eventCorePostgres = createEventCorePostgresMock();
  const createPostgresEventStore = eventCorePostgres.createPostgresEventStore;
  const {
    EVENT_STORE_GLOBAL_APPEND_ADVISORY_LOCK_KEY: _eventStoreGlobalAppendAdvisoryLockKey,
    buildStreamPrefixFilterSql: _buildStreamPrefixFilterSql,
    runInProjectionCascadeContext: _runInProjectionCascadeContext,
    getProjectionCascadeController: _getProjectionCascadeController,
    runBoundedProjectionCascade: _runBoundedProjectionCascade,
    ...mockedEventCorePostgres
  } = eventCorePostgres;

  return {
    ...actual,
    ...mockedEventCorePostgres,
    createPostgresEventStore: (options: { pool: object }) => {
      const store = createPostgresEventStore(options);
      return {
        ...store,
        readAll: async (input: Parameters<typeof store.readAll>[0]) => {
          const events = await store.readAll(input);
          await afterReadAllByPool.get(options.pool)?.();
          return events;
        },
        readStream: async (input: ReadStreamCall) => {
          const calls = readStreamCallsByPool.get(options.pool) ?? [];
          calls.push({ ...input });
          readStreamCallsByPool.set(options.pool, calls);
          const events = await store.readStream(
            ignoreReadStreamLimitByPool.has(options.pool) ? { ...input, limit: Number.MAX_SAFE_INTEGER } : input,
          );
          return alterHistoryByPool.get(options.pool)?.(events) ?? events;
        },
        readStreamInTransaction: async (client: object, input: ReadStreamCall) => {
          transactionStreamReads.push({ client, input: { ...input } });
          return store.readStream(input);
        },
      };
    },
  };
});

import { createProjectionGroupRuntime } from "./index-test-runtime-helpers";
import { runBoundedProjectionCascade } from "@chase-sets/event-core-postgres";
import {
  stageProductMeasurePublicationPart,
  takeProductMeasurePublication,
} from "@chase-sets/event-core-postgres/measure-publication-staging";
import {
  syntheticPublication,
  withMeasurePublicationStaging,
} from "@chase-sets/event-core-postgres/measure-publication-test-support";
import { createCheckpointKey } from "./subscription-store";

import {
  compactRuntimeSubscriptionLedgers,
  createSubscriptionRunner,
  listProjectionBlockedStreamDetails,
  LocalProjectorSubscriptionDeclarationError,
  NativeHostSubscriptionError,
  refreshProjectionGroupStatuses,
  resolveModuleSubscriptions,
  retryLocalProjectionBlockedStream,
  retryProjectionBlockedStream,
  summarizeProjectionReplayStatuses,
  summarizeRuntimeSubscriptionLedgers,
} from "./index";

describe("bounded context subscription runner", () => {
  it("blocks an incomplete Product Measure Publication as poison and retries without partial serving mutation", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const publication = await syntheticPublication();
    const subscription = {
      sourceContextName: "catalog",
      projectionName: "synthetic-measure-projection",
      subscriptionVersion: 1,
    };
    const key = createCheckpointKey(subscription);
    const staging = withMeasurePublicationStaging({ query: async () => ({ rows: [] }) });
    let serving: unknown = "prior-complete";
    let observedError: unknown;
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent(
        String(publication.completion.streamVersion),
        publication.completion.type,
        publication.completion.data,
        publication.completion.streamId,
      ),
    ]);
    const runner = createSubscriptionRunner("marketplace", targetPool as never, sourcePool as never, {
      ...subscription,
      subscriptionName: "synthetic.measure-publication",
      handlers: {
        [publication.completion.type]: async (event) => {
          try {
            const complete = await takeProductMeasurePublication(staging.db, key, event);
            serving = complete.products;
          } catch (error) {
            observedError = error;
            throw error;
          }
        },
      },
      eventTypes: [publication.completion.type],
      streamPrefixes: ["catalog.product-measures-"],
    });
    await expect(runner.runOnce()).resolves.toMatchObject({ state: "degraded", blockedStreams: 1, poisonEvents: 1 });
    expect(serving).toBe("prior-complete");
    expect(observedError).toMatchObject({
      name: "ProductMeasurePublicationError",
      code: "invalid_product_measure_publication",
      reason: "missing or duplicate part",
    });
    expect(getPoisonEventStore(targetPool).has(`${key}:evt_${publication.completion.streamVersion}`)).toBe(true);
    expect(getBlockedStreamStore(targetPool).get(`${key}:${publication.completion.streamId}`)).toMatchObject({
      state: "blocked",
    });
    for (const part of publication.parts) await stageProductMeasurePublicationPart(staging.db, key, part);
    await expect(
      retryProjectionBlockedStream({ subscriptionRunners: [runner] }, key, publication.completion.streamId),
    ).resolves.toMatchObject({ state: "resolved", appliedEvents: 1 });
    expect(serving).toEqual(publication.products);
    expect(staging.staged()).toEqual([]);
  });

  beforeEach(() => {
    resetMockPoolState();
    readStreamCallsByPool.clear();
    transactionStreamReads.length = 0;
    ignoreReadStreamLimitByPool.clear();
    afterReadAllByPool.clear();
    alterHistoryByPool.clear();
  });

  it.each([1, 500, 501, 1000])(
    "reads a complete bound source prefix of %i events, never the target or future",
    async (horizon) => {
      const sourcePool = createMockPool();
      const targetPool = createMockPool();
      const stream = "ordering.order-anchor";
      const type = "ordering.order-group.formed";
      sourceEventsByPool.set(
        sourcePool,
        Array.from({ length: horizon + 1 }, (_, index) =>
          createStoredEvent(
            String(index + 1),
            index + 1 === horizon ? type : "ordering.private",
            { version: index + 1 },
            stream,
          ),
        ),
      );
      const handler = vi.fn(async (_event, context?: ProjectorHandlerContext) => {
        expect(Object.keys(context!).sort()).toEqual([
          "db",
          "hasSourceProjectionApplied",
          "readSourceStreamHistory",
          "throwIfLeaseLost",
        ]);
        const history = await context!.readSourceStreamHistory!();
        expect(history.map((event) => event.streamVersion)).toEqual([horizon]);
        expect(history[0]?.data).toEqual({ version: horizon });
        expect(context!.db).not.toBe(sourcePool);
      });
      const runner = createSubscriptionRunner("fulfillment", targetPool as never, sourcePool as never, {
        subscriptionName: "admission",
        sourceContextName: "ordering",
        projectionName: "admission",
        subscriptionVersion: 1,
        eventTypes: [type],
        streamPrefixes: ["ordering.order-"],
        handlers: { [type]: handler },
      });
      await runner.runOnce();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(getPoisonEventStore(targetPool).size).toBe(0);
      expect([...getApplicationStatusStore(targetPool).values()]).toEqual(["applied"]);
      expect(readStreamCallsByPool.get(targetPool)).toBeUndefined();
      expect(readStreamCallsByPool.get(sourcePool)).toEqual(
        Array.from({ length: Math.ceil(horizon / 500) }, (_, index) => ({
          streamId: stream,
          fromVersion: index * 500 + 1,
          limit: Math.min(500, horizon - index * 500),
        })),
      );
    },
  );

  it("checks a source projection's application of the triggering event in the source context's storage", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const stream = "marketplace.listing-lst_1";
    const type = "marketplace.listing.photos-added";
    sourceEventsByPool.set(sourcePool, [createStoredEvent("7", type, {}, stream)]);
    const checks: { pool: string; values: readonly unknown[] }[] = [];
    for (const [name, pool] of [
      ["source", sourcePool],
      ["target", targetPool],
    ] as const) {
      const query = pool.query.bind(pool);
      pool.query = (async (sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("FROM event_subscription_checkpoints AS checkpoint") && sql.includes(") AS applied")) {
          checks.push({ pool: name, values });
          return { rows: [{ applied: name === "source" }] };
        }
        return query(sql, values);
      }) as typeof pool.query;
    }
    const answers: boolean[] = [];
    const runner = createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, {
      subscriptionName: "photo-invalidation",
      sourceContextName: "marketplace",
      projectionName: "photo-invalidation",
      subscriptionVersion: 1,
      eventTypes: [type],
      streamPrefixes: ["marketplace.listing-"],
      handlers: {
        [type]: async (_event, context) => {
          answers.push(await context!.hasSourceProjectionApplied!("marketplace-listing-projection:marketplace:v2"));
        },
      },
    });

    await runner.runOnce();

    expect(answers).toEqual([true]);
    expect(checks).toEqual([
      { pool: "source", values: ["marketplace-listing-projection:marketplace:v2", "evt_7", stream, "7"] },
    ]);
  });

  it("refuses to apply, retry or reset a subscription only the native host applies, but reads its status", async () => {
    const targetPool = createMockPool();
    const sourcePool = createMockPool();
    const type = "catalog.category.created";
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", type, {}, "catalog.category-c1")]);
    const subscription = {
      subscriptionName: "native.category",
      sourceContextName: "catalog",
      projectionName: "native-category",
      subscriptionVersion: 1,
      eventTypes: [type],
      handlers: {},
      nativeHost: true,
    };
    const runner = createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, subscription);
    expect(runner.nativeHost).toBe(true);
    const queries = vi.spyOn(targetPool, "query");
    const connects = vi.spyOn(targetPool, "connect");
    await expect(runner.runOnce()).rejects.toBeInstanceOf(NativeHostSubscriptionError);
    await expect(runner.retryBlockedStream("catalog.category-c1")).rejects.toBeInstanceOf(NativeHostSubscriptionError);
    await expect(runner.reset()).rejects.toBeInstanceOf(NativeHostSubscriptionError);
    expect(queries).not.toHaveBeenCalled();
    expect(connects).not.toHaveBeenCalled();
    expect(getCheckpointStore(targetPool).size).toBe(0);
    // Status stays readable: the host's dispatcher reads it.
    await expect(runner.refreshStatus()).resolves.toMatchObject({ lastGlobalPosition: "0" });
    // A native-host subscription must be a handlerless projection with declared events.
    expect(() =>
      createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, {
        ...subscription,
        handlers: { [type]: async () => undefined },
      }),
    ).toThrow("must be a handlerless projection");
    expect(() =>
      createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, {
        ...subscription,
        eventTypes: [],
      }),
    ).toThrow("must be a handlerless projection");
  });

  it("checks a source projection on the open transaction's client when source and target share one pool", async () => {
    const sharedPool = createMockPool();
    const stream = "marketplace.listing-lst_1";
    const type = "marketplace.listing.photos-added";
    sourceEventsByPool.set(sharedPool, [createStoredEvent("7", type, {}, stream)]);
    const checks: string[] = [];
    const isAppliedCheck = (sql: string) =>
      sql.includes("FROM event_subscription_checkpoints AS checkpoint") && sql.includes(") AS applied");
    const poolQuery = sharedPool.query.bind(sharedPool);
    sharedPool.query = (async (sql: string, values: readonly unknown[] = []) => {
      if (isAppliedCheck(sql)) {
        checks.push("pool");
        return { rows: [{ applied: true }] };
      }
      return poolQuery(sql, values);
    }) as typeof sharedPool.query;
    sharedPool.connect = async () => ({
      query: (async (sql: string, values: readonly unknown[] = []) => {
        if (isAppliedCheck(sql)) {
          checks.push("transaction client");
          return { rows: [{ applied: true }] };
        }
        return poolQuery(sql, values);
      }) as typeof sharedPool.query,
      release: () => undefined,
    });
    const answers: boolean[] = [];
    const runner = createSubscriptionRunner("discovery", sharedPool as never, sharedPool as never, {
      subscriptionName: "photo-invalidation",
      sourceContextName: "marketplace",
      projectionName: "photo-invalidation",
      subscriptionVersion: 1,
      eventTypes: [type],
      streamPrefixes: ["marketplace.listing-"],
      handlers: {
        [type]: async (_event, context) => {
          answers.push(await context!.hasSourceProjectionApplied!("marketplace-listing-projection:marketplace:v2"));
        },
      },
    });

    await runner.runOnce();

    expect(answers).toEqual([true]);
    expect(checks).toEqual(["transaction client"]);
  });

  it("reads a source prefix on the open transaction when both contexts share one pool", async () => {
    const sharedPool = createMockPool();
    const stream = "ordering.order-anchor";
    const type = "ordering.order-group.formed";
    sourceEventsByPool.set(
      sharedPool,
      Array.from({ length: 502 }, (_, index) =>
        createStoredEvent(String(index + 1), index === 500 ? type : "ordering.private", { at: index + 1 }, stream),
      ),
    );
    const transactionClients: unknown[] = [];
    const histories: unknown[] = [];
    const runner = createSubscriptionRunner("fulfillment", sharedPool as never, sharedPool as never, {
      subscriptionName: "admission",
      sourceContextName: "ordering",
      projectionName: "admission",
      subscriptionVersion: 1,
      eventTypes: [type],
      streamPrefixes: ["ordering.order-"],
      handlers: {
        [type]: async (_event, context) => {
          transactionClients.push(context!.db);
          histories.push((await context!.readSourceStreamHistory!()).map((event) => event.data));
        },
      },
    });

    await runner.runOnce();

    expect(histories).toEqual([[{ at: 501 }]]);
    // A second checkout here would wait for the backend this transaction already holds.
    expect(readStreamCallsByPool.get(sharedPool)).toBeUndefined();
    expect(transactionStreamReads.map(({ input }) => input)).toEqual([
      { streamId: stream, fromVersion: 1, limit: 500 },
      { streamId: stream, fromVersion: 501, limit: 1 },
    ]);
    expect(transactionStreamReads.every(({ client }) => client === transactionClients[0])).toBe(true);
  });

  it.each([
    "wrong stream",
    "wrong tenant",
    "gap",
    "zero",
    "unsafe",
    "duplicate",
    "oversized",
    "short",
    "future",
    "changed id",
    "changed type",
    "changed position",
    "changed trigger",
  ])("rejects %s history without successful application", async (problem) => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const stream = "ordering.order-anchor";
    const type = "ordering.order-group.formed";
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "ordering.private", {}, stream),
      createStoredEvent("2", type, {}, stream),
    ]);
    alterHistoryByPool.set(sourcePool, (events) => {
      const first = events[0]!;
      const last = events.at(-1)!;
      if (problem === "wrong stream") return [{ ...first, streamId: "foreign" }, last];
      if (problem === "wrong tenant") return [{ ...first, tenantId: "foreign" }, last];
      if (problem === "gap") return [{ ...first, streamVersion: 2 }, last];
      if (problem === "zero") return [{ ...first, streamVersion: 0 }, last];
      if (problem === "unsafe") return [{ ...first, streamVersion: Number.MAX_SAFE_INTEGER + 1 }, last];
      if (problem === "duplicate") return [first, first];
      if (problem === "oversized") return [first, last, last];
      if (problem === "short") return [first];
      if (problem === "future") return [{ ...first, globalPosition: "10" }, last];
      if (problem === "changed id") return [first, { ...last, eventId: "evt_wrong" }];
      if (problem === "changed type") return [first, { ...last, eventType: "ordering.private" }];
      if (problem === "changed position") return [first, { ...last, globalPosition: "1" }];
      return [first, { ...last, payload: { changed: true } }];
    });
    const effects = vi.fn();
    const runner = createSubscriptionRunner("fulfillment", targetPool as never, sourcePool as never, {
      subscriptionName: "admission",
      sourceContextName: "ordering",
      projectionName: "admission",
      subscriptionVersion: 1,
      eventTypes: [type],
      handlers: {
        [type]: async (_event, context) => {
          await context!.readSourceStreamHistory!();
          effects();
        },
      },
    });
    await runner.runOnce();
    expect(effects).not.toHaveBeenCalled();
    expect(getPoisonEventStore(targetPool).size).toBe(1);
    expect([...getApplicationStatusStore(targetPool).values()]).not.toContain("applied");
  });

  it.each(["single", "batch", "fallback", "blocked"])("supplies the reader in the %s handler path", async (path) => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const stream = "ordering.order-anchor";
    const type = "ordering.order-group.formed";
    const key = "admission:ordering:v1";
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", type, {}, stream),
      createStoredEvent("2", type, {}, stream),
    ]);
    let failed = false;
    const seen: number[] = [];
    const readerErrors: unknown[] = [];
    const runner = createSubscriptionRunner("fulfillment", targetPool as never, sourcePool as never, {
      subscriptionName: "admission",
      sourceContextName: "ordering",
      projectionName: "admission",
      subscriptionVersion: 1,
      checkpointBatchSize: path === "single" ? 1 : 100,
      handlers: {
        [type]: async (event, context) => {
          try {
            expect((await context!.readSourceStreamHistory!()).at(-1)?.id).toBe(event.id);
          } catch (error) {
            readerErrors.push(error);
            throw error;
          }
          if (path === "fallback" && !failed && event.streamVersion === 2) {
            failed = true;
            throw new Error("synthetic batch failure");
          }
          seen.push(event.streamVersion);
        },
      },
    });
    if (path === "blocked") {
      getBlockedStreamStore(targetPool).set(`${key}:${stream}`, {
        projectionKey: key,
        streamId: stream,
        firstBlockedGlobalPosition: "1",
        firstBlockedStreamVersion: 1,
        lastSeenGlobalPosition: "2",
        deferredEventCount: 0,
        state: "blocked",
      });
      const result = await runner.retryBlockedStream(stream);
      expect(readerErrors).toEqual([]);
      expect(result).toMatchObject({ state: "resolved" });
    } else await runner.runOnce();
    expect(readerErrors).toEqual([]);
    if (path !== "fallback") expect([...getPoisonEventStore(targetPool).values()]).toEqual([]);
    expect(seen).toContain(1);
    if (path !== "fallback") expect(seen).toContain(2);
    else expect(failed).toBe(true);
  });

  it("checks lease loss after a source page before returning history or applying effects", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const type = "ordering.order-group.formed";
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", type, {}, "ordering.order-anchor")]);
    let lost = false;
    const effects = vi.fn();
    alterHistoryByPool.set(sourcePool, (events) => {
      lost = true;
      return events;
    });
    const runner = createSubscriptionRunner("fulfillment", targetPool as never, sourcePool as never, {
      subscriptionName: "admission",
      sourceContextName: "ordering",
      projectionName: "admission",
      subscriptionVersion: 1,
      handlers: {
        [type]: async (_event, context) => {
          await context!.readSourceStreamHistory!();
          effects();
        },
      },
    });
    await expect(
      runner.runOnce({
        throwIfLeaseLost: () => {
          if (lost) throw new Error("lease lost");
        },
      }),
    ).rejects.toThrow("lease lost");
    expect(effects).not.toHaveBeenCalled();
    expect([...getApplicationStatusStore(targetPool).values()]).not.toContain("applied");
  });

  it("retries unavailable source history without poison or acknowledgement", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const type = "ordering.order-group.formed";
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", type, {}, "ordering.order-anchor")]);
    alterHistoryByPool.set(sourcePool, () => {
      throw Object.assign(new Error("source connection lost"), { code: "ECONNRESET" });
    });
    const effects = vi.fn();
    const runner = createSubscriptionRunner("fulfillment", targetPool as never, sourcePool as never, {
      subscriptionName: "admission",
      sourceContextName: "ordering",
      projectionName: "admission",
      subscriptionVersion: 1,
      handlers: {
        [type]: async (_event, context) => {
          await context!.readSourceStreamHistory!();
          effects();
        },
      },
    });
    await expect(runner.runOnce()).rejects.toMatchObject({ projectionFailureKind: "transient" });
    expect(getPoisonEventStore(targetPool).size).toBe(0);
    expect(getCheckpointStore(targetPool).get("admission:ordering:v1") ?? "0").toBe("0");
    expect(effects).not.toHaveBeenCalled();
    alterHistoryByPool.delete(sourcePool);
    await runner.runOnce();
    expect(effects).toHaveBeenCalledOnce();
    expect([...getApplicationStatusStore(targetPool).values()]).toEqual(["applied"]);
  });

  it("fails startup when a subscription declaration has no registered handler or local projector", () => {
    const targetPool = createMockPool();

    expect(() =>
      resolveModuleSubscriptions([
        {
          contextName: "inventory",
          module: {
            contextName: "inventory",
            eventSubscriptions: [
              {
                sourceContextName: "catalog",
                projectionName: "foo.bar-projection",
                subscriptionVersion: 1,
                projectionHandlerSetNames: ["foo.bar-projection"],
              },
            ],
            buildSubscriptions: () => [],
          } as unknown as BcApiModule,
          services: {},
          pool: targetPool as never,
          projectionHandlerSets: [],
        },
      ]),
    ).toThrow(
      "Context 'inventory' declares an event subscription from source context 'catalog' for projection 'foo.bar-projection', but no registered handler can resolve it.",
    );
  });

  it("fails startup when a reaction declaration has no registered handler", () => {
    const reactionDeclaration = {
      sourceContextName: "identity",
      reactionName: "send-welcome-email",
      subscriptionVersion: 3,
      reactionHandlerSetNames: ["send-welcome-email"],
    } as const satisfies BcEventReactionDeclaration;
    const notificationModule = Object.assign(
      {
        contextName: "notifications",
        buildSubscriptions() {
          return [];
        },
      },
      { eventReactions: [reactionDeclaration] },
    ) as unknown as BcApiModule;

    expect(() =>
      resolveModuleSubscriptions([
        {
          contextName: "notifications",
          module: notificationModule,
          services: {},
          pool: createMockPool() as never,
          projectionHandlerSets: [],
        },
      ]),
    ).toThrow(
      "Context 'notifications' declares an event reaction from source context 'identity' for reaction 'send-welcome-email', but no registered handler can resolve it.",
    );
  });

  it("refuses a bumped manifest subscription version when only a local projector can resolve it", () => {
    const pool = createMockPool();
    let thrown: unknown;

    try {
      resolveModuleSubscriptions([
        {
          contextName: "checkout",
          module: {
            contextName: "checkout",
            eventSubscriptions: [
              {
                sourceContextName: "checkout",
                projectionName: "checkout.session-projection",
                subscriptionVersion: 2,
                projectionHandlerSetNames: ["checkout.session-projection"],
              },
            ],
            buildSubscriptions: () => [],
          } as unknown as BcApiModule,
          services: {},
          pool: pool as never,
          projectionHandlerSets: [
            {
              projectionName: "checkout.session-projection",
              handlers: {
                "checkout.session.started": async () => undefined,
              },
            },
          ],
        },
      ]);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(LocalProjectorSubscriptionDeclarationError);
    expect(thrown).toMatchObject({
      name: "LocalProjectorSubscriptionDeclarationError",
      message:
        "Context 'checkout' declares an event subscription from source context 'checkout' for projection 'checkout.session-projection', but only a local ProjectionHandlerSet resolves it. Register a subscription handler for the declaration or remove the declaration.",
    });
  });

  it("refuses declaration and local-projector disagreement instead of crossing the metadata boundary", () => {
    const moduleWithManifestOnlySubscription = Object.assign(
      {
        contextName: "collections",
        buildSubscriptions: () => [],
      },
      {
        eventSubscriptions: [
          {
            sourceContextName: "collections",
            projectionName: "collections.saved-search-projection",
            subscriptionVersion: 9,
            order: 77,
            eventTypes: ["collections.saved-search.declared-only"],
            projectionHandlerSetNames: ["collections.saved-search-projection"],
          },
        ],
      },
    ) as unknown as BcApiModule;

    expect(() =>
      resolveModuleSubscriptions([
        {
          contextName: "collections",
          module: moduleWithManifestOnlySubscription,
          services: {},
          pool: createMockPool() as never,
          projectionHandlerSets: [
            {
              projectionName: "collections.unrelated-local-projection",
              handlers: {
                "collections.unrelated.recorded": async () => undefined,
              },
            },
            {
              projectionName: "collections.saved-search-projection",
              handlers: {
                "collections.saved-search.local-only": async () => undefined,
              },
            },
          ],
        },
      ]),
    ).toThrow(
      "Context 'collections' declares an event subscription from source context 'collections' for projection 'collections.saved-search-projection', but only a local ProjectionHandlerSet resolves it. Register a subscription handler for the declaration or remove the declaration.",
    );
  });

  it("creates a runner for a local projector with no manifest subscription declaration", () => {
    const [runner] = resolveModuleSubscriptions([
      {
        contextName: "checkout",
        module: {
          contextName: "checkout",
          buildSubscriptions: () => [],
        } as unknown as BcApiModule,
        services: {},
        pool: createMockPool() as never,
        projectionHandlerSets: [
          {
            projectionName: "checkout.session-projection",
            handlers: {
              "checkout.session.started": async () => undefined,
            },
            eventTypes: ["checkout.session.started"],
            streamPrefixes: ["checkout.session-"],
            checkpointBatchSize: 1,
          },
        ],
      },
    ]);

    expect(runner).toMatchObject({
      checkpointBatchSize: 1,
      checkpointKey: "checkout.session-projection:checkout:v1",
      eventTypes: ["checkout.session.started"],
      order: 0,
      projectionName: "checkout.session-projection",
      sourceContextName: "checkout",
      streamPrefixes: ["checkout.session-"],
      subscriptionVersion: 1,
      targetContextName: "checkout",
    });
  });

  it("reads a local projector's events in the page that fits their types", async () => {
    const firstPage = async (eventType: string) => {
      const pool = createMockPool();
      const [runner] = resolveModuleSubscriptions([
        {
          contextName: "ordering",
          module: { contextName: "ordering", buildSubscriptions: () => [] } as unknown as BcApiModule,
          services: {},
          pool: pool as never,
          projectionHandlerSets: [
            createProjectionHandlerSet({
              projectionName: "ordering.order-projection",
              handlers: { [eventType]: async () => undefined },
            }),
          ],
        },
      ]);
      await runner!.runOnce();
      return getReadAllCalls(pool)[0]?.limit;
    };

    expect(await firstPage("ordering.order.shipped")).toBe(100);
    expect(await firstPage("ordering.order.created")).toBe(20);
  });

  it("does not let a same-named local projector resolve a cross-context declaration", () => {
    expect(() =>
      resolveModuleSubscriptions([
        {
          contextName: "marketplace",
          module: {
            contextName: "marketplace",
            eventSubscriptions: [
              {
                sourceContextName: "checkout",
                projectionName: "checkout-something-projection",
                subscriptionVersion: 1,
                projectionHandlerSetNames: ["checkout-something-projection"],
              },
            ],
            buildSubscriptions: () => [],
          } as unknown as BcApiModule,
          services: {},
          pool: createMockPool() as never,
          projectionHandlerSets: [
            {
              projectionName: "checkout-something-projection",
              handlers: {
                "marketplace.listing.published": async () => undefined,
              },
            },
          ],
        },
      ]),
    ).toThrow(
      "Context 'marketplace' declares an event subscription from source context 'checkout' for projection 'checkout-something-projection', but no registered handler can resolve it.",
    );
  });

  it("fails when exposed declaration discovery is empty despite a manifest-built handler", () => {
    const manifest = {
      eventSubscriptions: [
        {
          sourceContextName: "catalog",
          projectionName: "inventory-catalog-item-projection",
          subscriptionVersion: 1,
          projectionHandlerSetNames: ["inventory-catalog-item-projection"],
        },
      ],
    };
    const builtSubscriptions = buildEventSubscriptionsFromManifest({
      contextName: "inventory",
      manifest,
      handlers: {
        "catalog.inventory-catalog-item-projection": () => ({
          "catalog.catalog-item.published": async () => undefined,
        }),
      },
    });

    expect(() =>
      resolveModuleSubscriptions([
        {
          contextName: "inventory",
          module: {
            contextName: "inventory",
            eventSubscriptions: [],
            buildSubscriptions: () => builtSubscriptions,
          } as unknown as BcApiModule,
          services: {},
          pool: createMockPool() as never,
          projectionHandlerSets: [],
        },
      ]),
    ).toThrow(
      "Context 'inventory' built an event subscription from source context 'catalog' for projection 'inventory-catalog-item-projection', but its exposed eventSubscriptions declarations do not contain it.",
    );
  });

  it("does not resolve declarations or construct handlers for source-only mounts", () => {
    const buildSubscriptions = vi.fn(() => {
      throw new Error("source-only handler construction must stay skipped");
    });

    expect(
      resolveModuleSubscriptions([
        {
          contextName: "fulfillment",
          mountRole: "source-only",
          module: {
            contextName: "fulfillment",
            eventSubscriptions: [
              {
                sourceContextName: "ordering",
                projectionName: "fulfillment-order-source-projection",
                subscriptionVersion: 1,
                projectionHandlerSetNames: ["fulfillment-order-source-projection"],
              },
            ],
            buildSubscriptions,
          } as unknown as BcApiModule,
          services: {},
          pool: createMockPool() as never,
          projectionHandlerSets: [],
        },
      ]),
    ).toEqual([]);
    expect(buildSubscriptions).not.toHaveBeenCalled();
  });

  it("fails startup when declared event filters omit a handled event type", () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();

    expect(() =>
      resolveModuleSubscriptions([
        {
          contextName: "catalog",
          module: {
            contextName: "catalog",
            buildSubscriptions: () => [],
          } as unknown as BcApiModule,
          services: {},
          pool: sourcePool as never,
          projectionHandlerSets: [],
        },
        {
          contextName: "inventory",
          module: {
            contextName: "inventory",
            eventSubscriptions: [
              {
                sourceContextName: "catalog",
                projectionName: "inventory-catalog-item-projection",
                subscriptionVersion: 1,
                projectionHandlerSetNames: ["inventory-catalog-item-projection"],
                eventTypes: ["catalog.catalog-item.published"],
              },
            ],
            buildSubscriptions: () => [
              {
                subscriptionName: "inventory.catalog-item-projection",
                sourceContextName: "catalog",
                projectionName: "inventory-catalog-item-projection",
                subscriptionVersion: 1,
                handlers: {
                  "catalog.catalog-item.published": async () => undefined,
                  "catalog.catalog-item.retired": async () => undefined,
                },
                eventTypes: ["catalog.catalog-item.published"],
              },
            ],
          } as unknown as BcApiModule,
          services: {},
          pool: targetPool as never,
          projectionHandlerSets: [],
        },
      ]),
    ).toThrow(
      "Context 'inventory' subscription 'inventory.catalog-item-projection' for projection 'inventory-catalog-item-projection' declares eventTypes that do not cover handler event types. Missing: [catalog.catalog-item.retired].",
    );
  });

  it("skips opt-in subscriptions when their source context is not mounted", () => {
    const targetPool = createMockPool();

    const runners = resolveModuleSubscriptions([
      {
        contextName: "platform-operations",
        module: {
          contextName: "platform-operations",
          eventSubscriptions: [
            {
              sourceContextName: "marketplace",
              sourceContextMount: "when-mounted",
              projectionName: "reported-content-queue-projection",
              subscriptionVersion: 1,
              projectionHandlerSetNames: ["reported-content-queue-projection"],
              eventTypes: ["marketplace.report.submitted"],
            },
          ],
          buildSubscriptions: () => [
            {
              subscriptionName: "platform-operations.reported-content-queue-projection",
              sourceContextName: "marketplace",
              sourceContextMount: "when-mounted",
              projectionName: "reported-content-queue-projection",
              subscriptionVersion: 1,
              handlers: {
                "marketplace.report.submitted": async () => undefined,
              },
              eventTypes: ["marketplace.report.submitted"],
            },
          ],
        } as unknown as BcApiModule,
        services: {},
        pool: targetPool as never,
        projectionHandlerSets: [],
      },
    ]);

    expect(runners).toEqual([]);
  });

  it("skips all-sources subscriptions until every projection source context is mounted", () => {
    const orderingPool = createMockPool();
    const authPool = createMockPool();

    const runners = resolveModuleSubscriptions([
      {
        contextName: "ordering",
        module: {
          contextName: "ordering",
          buildSubscriptions: () => [],
        } as unknown as BcApiModule,
        services: {},
        pool: orderingPool as never,
        projectionHandlerSets: [],
      },
      {
        contextName: "auth",
        module: {
          contextName: "auth",
          eventSubscriptions: [
            {
              sourceContextName: "ordering",
              sourceContextMount: "when-all-sources-mounted",
              projectionName: "auth-agent-order-webhook-projection",
              subscriptionVersion: 1,
              projectionHandlerSetNames: ["auth-agent-order-webhook-projection"],
              eventTypes: ["ordering.order.created"],
            },
          ],
          projectionGroups: [
            {
              projectionName: "auth-agent-order-webhook-projection",
              sourceContextNames: ["ordering", "payments"],
              sourceContextMount: "when-all-sources-mounted",
              ownedTables: ["identity_agent_webhook_deliveries"],
              resetStrategy: "append-only-no-reset",
              requiredDuringBootstrap: false,
            },
          ],
          buildSubscriptions: () => [
            {
              subscriptionName: "auth.agent-order-webhook-projection",
              sourceContextName: "ordering",
              sourceContextMount: "when-all-sources-mounted",
              projectionName: "auth-agent-order-webhook-projection",
              subscriptionVersion: 1,
              handlers: {
                "ordering.order.created": async () => undefined,
              },
              eventTypes: ["ordering.order.created"],
            },
          ],
        } as unknown as BcApiModule,
        services: {},
        pool: authPool as never,
        projectionHandlerSets: [],
      },
    ]);

    expect(runners).toEqual([]);
  });

  it("derives event filters from handler keys when no eventTypes are declared", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }),
      createStoredEvent("2", "catalog.catalog-item.retired", { itemId: "cat_1" }),
    ]);

    const [runner] = resolveModuleSubscriptions([
      {
        contextName: "catalog",
        module: {
          contextName: "catalog",
          buildSubscriptions: () => [],
        } as unknown as BcApiModule,
        services: {},
        pool: sourcePool as never,
        projectionHandlerSets: [],
      },
      {
        contextName: "inventory",
        module: {
          contextName: "inventory",
          eventSubscriptions: [
            {
              sourceContextName: "catalog",
              projectionName: "inventory-catalog-item-projection",
              subscriptionVersion: 1,
              projectionHandlerSetNames: ["inventory-catalog-item-projection"],
            },
          ],
          buildSubscriptions: () => [
            {
              subscriptionName: "inventory.catalog-item-projection",
              sourceContextName: "catalog",
              projectionName: "inventory-catalog-item-projection",
              subscriptionVersion: 1,
              handlers: {
                "catalog.catalog-item.published": async () => undefined,
              },
            },
          ],
        } as unknown as BcApiModule,
        services: {},
        pool: targetPool as never,
        projectionHandlerSets: [],
      },
    ]);

    await runner.runOnce();

    expect(getReadAllCalls(sourcePool)[0]).toMatchObject({
      eventTypes: ["catalog.catalog-item.published"],
    });
    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "2",
      sourceHeadGlobalPosition: "2",
      outstandingEventCount: "0",
    });
  });

  it("passes lease-loss cancellation checks into subscription handlers", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" })]);
    const throwIfLeaseLost = vi.fn();
    const handler = vi.fn(async (_event, context) => {
      context?.throwIfLeaseLost?.();
    });
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": handler,
      },
    });

    await runner.runOnce({ throwIfLeaseLost });

    expect(handler).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ throwIfLeaseLost }));
    expect(throwIfLeaseLost).toHaveBeenCalled();
  });

  it("uses subscription projection budget overrides for oversized normal applies", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_heavy" }, "catalog.item-cat_heavy"),
    ]);
    let now = 1_000;
    const originalNow = Date.now;
    Date.now = () => now;
    const runner = createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, {
      subscriptionName: "discovery.catalog-search-projection",
      sourceContextName: "catalog",
      projectionName: "discovery-search-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          now = 61_000;
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
      projectionTransactionTimeoutMs: 120_000,
      projectionStatementTimeoutMs: 120_000,
    });

    try {
      await expect(runner.runOnce({ statementTimeoutMs: 30_000 })).resolves.toMatchObject({
        processed: 1,
        lastGlobalPosition: "1",
      });
    } finally {
      Date.now = originalNow;
    }

    expect(targetQuery).toHaveBeenCalledWith("SELECT set_config('statement_timeout', $1, true)", ["120000ms"]);
    expect(getApplicationStatusStore(targetPool).get("discovery-search-item-projection:catalog:v1:evt_1")).toBe(
      "applied",
    );
    expect(getCheckpointStore(targetPool).get("discovery-search-item-projection:catalog:v1")).toBe("1");
  });

  it("uses subscription projection budget overrides when retrying blocked streams", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    const streamId = "catalog.item-cat_heavy";
    const projectionKey = "discovery-item-detail-projection:catalog:v1";
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_heavy" }, streamId),
    ]);
    getBlockedStreamStore(targetPool).set(`${projectionKey}:${streamId}`, {
      projectionKey,
      streamId,
      firstBlockedGlobalPosition: "1",
      firstBlockedStreamVersion: 1,
      lastSeenGlobalPosition: "1",
      deferredEventCount: 0,
      state: "blocked",
    });
    let now = 1_000;
    const originalNow = Date.now;
    Date.now = () => now;
    const runner = createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, {
      subscriptionName: "discovery.catalog-detail-projection",
      sourceContextName: "catalog",
      projectionName: "discovery-item-detail-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          now = 61_000;
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
      projectionTransactionTimeoutMs: 120_000,
      projectionStatementTimeoutMs: 120_000,
    });

    try {
      await expect(runner.retryBlockedStream(streamId, { statementTimeoutMs: 30_000 })).resolves.toMatchObject({
        state: "resolved",
        inspectedEvents: 1,
        appliedEvents: 1,
      });
    } finally {
      Date.now = originalNow;
    }

    expect(targetQuery).toHaveBeenCalledWith("SELECT set_config('statement_timeout', $1, true)", ["120000ms"]);
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("applied");
    expect(getBlockedStreamStore(targetPool).get(`${projectionKey}:${streamId}`)?.state).toBe("resolved");
  });

  it("window B: returns its own durable checkpoint when an older refresh finishes during its source-head read", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const subscription = {
      subscriptionName: "synthetic.target-projection",
      sourceContextName: "synthetic-source",
      projectionName: "synthetic-target-projection",
      subscriptionVersion: 1,
      handlers: {},
      eventTypes: ["synthetic.event"],
    };
    const checkpointKey = createCheckpointKey(subscription);
    getCheckpointStore(targetPool).set(checkpointKey, "0");
    sourceHeadByPool.set(sourcePool, "9");
    const olderErrorSummary = createPassBarrier();
    const decisionSourceHead = createPassBarrier();
    const targetQuery = targetPool.query.bind(targetPool);
    let summaryReads = 0;
    vi.spyOn(targetPool, "query").mockImplementation(async (sql, params) => {
      const result = await targetQuery(sql, params);
      if (sql.includes("AS blocked_stream_count") && ++summaryReads === 1) {
        await olderErrorSummary.wait();
      }
      return result;
    });
    const sourceQuery = sourcePool.query.bind(sourcePool);
    let headReads = 0;
    vi.spyOn(sourcePool, "query").mockImplementation(async (sql, params) => {
      const result = await sourceQuery(sql, params);
      if (sql.includes("pg_sequence_last_value") && ++headReads === 1) {
        await decisionSourceHead.wait();
      }
      return result;
    });
    const runner = createSubscriptionRunner("synthetic-target", targetPool as never, sourcePool as never, subscription);

    const olderRefresh = runner.refreshStatus();
    await olderErrorSummary.entered;
    getCheckpointStore(targetPool).set(checkpointKey, "4");
    const decisionRefresh = runner.refreshStatus();
    await decisionSourceHead.entered;
    olderErrorSummary.release();
    const olderStatus = await olderRefresh;
    decisionSourceHead.release();
    const decisionStatus = await decisionRefresh;

    expect(olderStatus).toMatchObject({
      lastGlobalPosition: "0",
      sourceHeadGlobalPosition: "9",
      outstandingEventCount: "9",
    });
    expect(decisionStatus).toMatchObject({
      checkpointKey,
      initialized: true,
      recoveryRequired: false,
      lastGlobalPosition: "4",
      sourceHeadGlobalPosition: "9",
      outstandingEventCount: "5",
      sourceLagEventCount: "5",
      blockedStreamCount: 0,
      poisonEventCount: 0,
    });
    expect(summaryReads).toBe(2);
    expect(headReads).toBe(2);
  });

  it("refreshes source lag without scanning applicable event lag", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const sourceQuery = vi.spyOn(sourcePool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }),
      createStoredEvent("2", "catalog.category.created", { categoryId: "ctg_1" }),
      createStoredEvent("3", "catalog.catalog-item.published", { itemId: "cat_2" }),
    ]);
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
    });

    const status = await runner.refreshStatus();

    expect(status.sourceLagEventCount).toBe("3");
    expect(status.applicableLagEstimate).toBeNull();
    expect(sourceQuery.mock.calls.some(([sql]) => String(sql).includes("SELECT COUNT(*) AS count"))).toBe(false);

    // A caller with a position of its own gets the checkpoint, and changes nothing for the others.
    const kept = runner.getStatus();
    sourceQuery.mockClear();
    getCheckpointStore(targetPool).set(runner.checkpointKey, "2");
    await expect(runner.refreshStatus({ sourceHead: false })).resolves.toMatchObject({ lastGlobalPosition: "2" });
    expect(sourceQuery).not.toHaveBeenCalled();
    expect(runner.getStatus()).toEqual(kept);
  });

  it("surfaces reaction-kind subscription status separately from projection subscriptions", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const runner = createSubscriptionRunner("ordering", targetPool as never, sourcePool as never, {
      subscriptionName: "ordering.inventory-reservation-outcomes",
      handlerKind: "reaction",
      sourceContextName: "inventory",
      projectionName: "ordering-inventory-reservation-outcomes",
      reactionName: "ordering-inventory-reservation-outcomes",
      subscriptionVersion: 1,
      handlers: {
        "inventory.reservation.confirmed": async () => undefined,
      },
      eventTypes: ["inventory.reservation.confirmed"],
    });

    expect(runner.handlerKind).toBe("reaction");
    expect(runner.checkpointKey).toBe("ordering-inventory-reservation-outcomes:inventory:v1");
    expect(runner.getStatus()).toMatchObject({
      checkpointKey: "ordering-inventory-reservation-outcomes:inventory:v1",
      subscriptionName: "ordering.inventory-reservation-outcomes",
      handlerKind: "reaction",
      projectionName: "ordering-inventory-reservation-outcomes",
      sourceContextName: "inventory",
      targetContextName: "ordering",
      subscriptionVersion: 1,
      state: "idle",
    });
  });

  it("does not move in-memory status behind events observed after the captured source head", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceHeadByPool.set(sourcePool, "1");
    sourceEventsByPool.set(sourcePool, [createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_1" })]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
    });

    await runner.runOnce();

    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "2",
      sourceHeadGlobalPosition: "2",
      outstandingEventCount: "0",
      state: "caught-up",
    });
  });

  it.each([false, true])("bounds short-pass progress during application (refresh=%s)", async (refresh) => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const barrier = createPassBarrier();
    const first = createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" });
    const appended = createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" });
    sourceEventsByPool.set(sourcePool, [first]);
    const appliedIds: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      batchSize: 3,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          if (event.id === first.eventId) await barrier.wait();
          appliedIds.push(String(event.id));
        },
      },
    });
    const firstPass = runner.runOnce({ settleIdleCheckpoints: true });
    try {
      await barrier.entered;
      sourceEventsByPool.set(sourcePool, [first, appended]);
      if (refresh) {
        expect(await runner.refreshStatus()).toMatchObject({
          sourceHeadGlobalPosition: "2",
          lastGlobalPosition: "0",
          outstandingEventCount: "2",
          state: "running",
        });
      }
    } finally {
      barrier.release();
    }
    expect(await firstPass).toMatchObject({ processed: 1, lastGlobalPosition: "1" });
    expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("1");
    expect(getCheckpointWriteCountStore(targetPool).get(runner.checkpointKey)).toBe(1);
    expect(appliedIds).toEqual([first.eventId]);
    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "1",
      sourceHeadGlobalPosition: refresh ? "2" : "1",
      outstandingEventCount: refresh ? "1" : "0",
      state: refresh ? "behind" : "caught-up",
    });
    expect(await runner.runOnce()).toMatchObject({ processed: 1, lastGlobalPosition: "2" });
    expect(await runner.runOnce()).toMatchObject({ processed: 0, lastGlobalPosition: "2" });
    expect(appliedIds).toEqual([first.eventId, appended.eventId]);
    expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("2");
  });

  it.each([0, 1, 2, 3])("bounds a %i-event pass after read capture", async (count) => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const barrier = createPassBarrier();
    const initial = Array.from({ length: count }, (_, index) =>
      createStoredEvent(String(index + 1), "catalog.catalog-item.published", { itemId: `cat_${index + 1}` }),
    );
    const appended = createStoredEvent(String(count + 1), "catalog.catalog-item.published", { itemId: "cat_tail" });
    sourceEventsByPool.set(sourcePool, initial);
    afterReadAllByPool.set(sourcePool, barrier.wait);
    const appliedIds: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      batchSize: 3,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          appliedIds.push(String(event.id));
        },
      },
    });
    const firstPass = runner.runOnce({ settleIdleCheckpoints: true });
    try {
      await barrier.entered;
      sourceEventsByPool.set(sourcePool, [...initial, appended]);
      expect(await runner.refreshStatus()).toMatchObject({ sourceHeadGlobalPosition: String(count + 1) });
    } finally {
      afterReadAllByPool.delete(sourcePool);
      barrier.release();
    }
    expect(await firstPass).toMatchObject({ processed: count, lastGlobalPosition: String(count), state: "running" });
    expect(getCheckpointStore(targetPool).get(runner.checkpointKey) ?? "0").toBe(String(count));
    expect(appliedIds).toEqual(initial.map((event) => event.eventId));
    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: String(count),
      sourceHeadGlobalPosition: String(count + 1),
      outstandingEventCount: "1",
      sourceLagEventCount: "1",
      applicableLagEstimate: null,
      state: "behind",
    });
    expect(await runner.runOnce()).toMatchObject({ processed: 1, lastGlobalPosition: String(count + 1) });
    expect(await runner.runOnce()).toMatchObject({ processed: 0 });
    expect(appliedIds).toEqual([...initial, appended].map((event) => event.eventId));
  });

  it.each([
    { count: 0, pauseAt: "save" },
    { count: 0, pauseAt: "summary" },
    { count: 1, pauseAt: "save" },
    { count: 1, pauseAt: "summary" },
  ])("bounds a $count-event pass during $pauseAt", async ({ count, pauseAt }) => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const barrier = createPassBarrier();
    const relevant = createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }, "catalog.item-1");
    const irrelevant = createStoredEvent("2", "catalog.catalog-item.published", {}, "catalog.category-2");
    const initial = count ? [relevant, irrelevant] : [irrelevant];
    const appended = createStoredEvent("3", "catalog.catalog-item.published", { itemId: "cat_3" }, "catalog.item-3");
    sourceEventsByPool.set(sourcePool, initial);
    const query = targetPool.query.bind(targetPool);
    let paused = false;
    vi.spyOn(targetPool, "query").mockImplementation(async (sql, params) => {
      const result = await query(sql, params);
      const shouldPause =
        pauseAt === "save"
          ? sql.includes("INSERT INTO event_subscription_checkpoints") && params?.[4] === "2"
          : sql.includes("AS blocked_stream_count");
      if (!paused && shouldPause) {
        paused = true;
        await barrier.wait();
      }
      return result;
    });
    const appliedIds: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      streamPrefixes: ["catalog.item-"],
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          appliedIds.push(String(event.id));
        },
      },
    });
    const firstPass = runner.runOnce({ settleIdleCheckpoints: true });
    try {
      await barrier.entered;
      sourceEventsByPool.set(sourcePool, [...initial, appended]);
      expect(await runner.refreshStatus()).toMatchObject({ sourceHeadGlobalPosition: "3" });
    } finally {
      barrier.release();
    }
    expect(await firstPass).toMatchObject({ processed: count, lastGlobalPosition: "2", state: "running" });
    expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("2");
    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "2",
      sourceHeadGlobalPosition: "3",
      outstandingEventCount: "1",
      sourceLagEventCount: "1",
      applicableLagEstimate: null,
      state: "behind",
    });
    expect(await runner.runOnce()).toMatchObject({ processed: 1, lastGlobalPosition: "3" });
    expect(appliedIds).toEqual(count ? [relevant.eventId, appended.eventId] : [appended.eventId]);
  });

  it("persists versioned checkpoints and replays a new subscription version from origin", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" }),
    ]);

    const seenByVersion: string[] = [];
    const runnerV1 = createSubscriptionRunner("ordering", targetPool as never, sourcePool as never, {
      subscriptionName: "ordering.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "ordering-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          seenByVersion.push(`v1:${event.globalPosition}`);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      order: 10,
    });

    await runnerV1.runOnce();
    expect(seenByVersion).toEqual(["v1:1", "v1:2"]);
    expect(getCheckpointStore(targetPool).get("ordering-catalog-item-projection:catalog:v1")).toBe("2");

    const runnerV2 = createSubscriptionRunner("ordering", targetPool as never, sourcePool as never, {
      subscriptionName: "ordering.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "ordering-catalog-item-projection",
      subscriptionVersion: 2,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          seenByVersion.push(`v2:${event.globalPosition}`);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      order: 10,
    });

    await runnerV2.runOnce();
    expect(seenByVersion).toEqual(["v1:1", "v1:2", "v2:1", "v2:2"]);
    expect(getCheckpointStore(targetPool).get("ordering-catalog-item-projection:catalog:v2")).toBe("2");
  });

  it("versioned subscription replays facts behind the previous checkpoint", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    // A mixed history: a thin fact from before payload enrichment, an enriched fact the
    // v1 reader filtered past, and facts v1 already applied.
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "fulfillment.shipment.dispatched", { shipmentId: "shp_1", dispatchedAt: "2026-08-01" }),
      createStoredEvent("2", "fulfillment.shipment.delivered", { shipmentId: "shp_1", orderId: "ord_1" }),
      createStoredEvent("3", "fulfillment.shipment.dispatched", {
        shipmentId: "shp_2",
        dispatchedAt: "2026-08-03",
        orderId: "ord_2",
        buyerAccountId: "acc_buyer",
        sellerAccountId: "acc_seller",
        trackingIdentifier: "1Z9",
      }),
      createStoredEvent("4", "fulfillment.shipment.delivered", { shipmentId: "shp_2", orderId: "ord_2" }),
    ]);

    const projectionName = "versioned-facts-projection";
    const enrichedKeys = ["orderId", "buyerAccountId", "sellerAccountId", "trackingIdentifier"];
    // Stand-in for a consumer that routes only on fully enriched facts: eligibility is
    // shape-based, not deployment-time-based, and identity derives from the event alone.
    function recordFact(
      sink: string[],
      event: Readonly<{ id: string; type: string; data: Readonly<Record<string, unknown>> }>,
    ) {
      if (event.type.endsWith(".dispatched") && !enrichedKeys.every((key) => Object.hasOwn(event.data, key))) {
        return;
      }
      const key = `${event.type}:${event.id}`;
      sink.push(`${key}|delivery:v1:${encodeURIComponent(key)}:web:1`);
    }

    const v1Notified: string[] = [];
    const runnerV1 = createSubscriptionRunner("notifications", targetPool as never, sourcePool as never, {
      subscriptionName: "notifications.versioned-facts-projection",
      sourceContextName: "fulfillment",
      projectionName,
      subscriptionVersion: 1,
      handlers: {
        "fulfillment.shipment.delivered": async (event) => {
          recordFact(v1Notified, event);
        },
      },
      eventTypes: ["fulfillment.shipment.delivered"],
      order: 30,
    });

    await runnerV1.runOnce();
    const v1Retained = [...v1Notified];
    expect(v1Retained).toEqual([
      "fulfillment.shipment.delivered:evt_2|delivery:v1:fulfillment.shipment.delivered%3Aevt_2:web:1",
      "fulfillment.shipment.delivered:evt_4|delivery:v1:fulfillment.shipment.delivered%3Aevt_4:web:1",
    ]);
    expect(getCheckpointStore(targetPool).get(`${projectionName}:fulfillment:v1`)).toBe("4");

    const createV2Runner = (sink: string[]) =>
      createSubscriptionRunner("notifications", targetPool as never, sourcePool as never, {
        subscriptionName: "notifications.versioned-facts-projection",
        sourceContextName: "fulfillment",
        projectionName,
        subscriptionVersion: 2,
        handlers: {
          "fulfillment.shipment.dispatched": async (event) => {
            recordFact(sink, event);
          },
          "fulfillment.shipment.delivered": async (event) => {
            recordFact(sink, event);
          },
        },
        eventTypes: ["fulfillment.shipment.dispatched", "fulfillment.shipment.delivered"],
        order: 30,
      });

    const readAllCallsBeforeV2 = getReadAllCalls(sourcePool).length;
    const v2Notified: string[] = [];
    await createV2Runner(v2Notified).runOnce();
    const v2Retained = [...v2Notified];

    // v2 reads from its own absent checkpoint, so it replays the whole window.
    expect(getReadAllCalls(sourcePool)[readAllCallsBeforeV2]).toMatchObject({
      afterGlobalPosition: "0",
      eventTypes: ["fulfillment.shipment.dispatched", "fulfillment.shipment.delivered"],
    });
    // The thin fact at position 1 skips; only the enriched gap fact behind v1 notifies.
    expect(v2Retained).toEqual([
      "fulfillment.shipment.delivered:evt_2|delivery:v1:fulfillment.shipment.delivered%3Aevt_2:web:1",
      "fulfillment.shipment.dispatched:evt_3|delivery:v1:fulfillment.shipment.dispatched%3Aevt_3:web:1",
      "fulfillment.shipment.delivered:evt_4|delivery:v1:fulfillment.shipment.delivered%3Aevt_4:web:1",
    ]);
    // The already applied Delivered facts replay to exactly their retained identities.
    expect(v2Retained.filter((identity) => identity.startsWith("fulfillment.shipment.delivered:"))).toEqual(v1Retained);
    expect(getCheckpointStore(targetPool).get(`${projectionName}:fulfillment:v2`)).toBe("4");
    // v1 keeps its own retained cursor and applied set.
    expect(getCheckpointStore(targetPool).get(`${projectionName}:fulfillment:v1`)).toBe("4");
    expect(v1Notified).toEqual(v1Retained);

    // Day-after steady state: a caught-up rerun and a restarted runner are both inert.
    await createV2Runner(v2Notified).runOnce();
    const restarted: string[] = [];
    const restartedRunner = createV2Runner(restarted);
    await restartedRunner.runOnce();
    expect(v2Notified).toEqual(v2Retained);
    expect(restarted).toEqual([]);
    expect(restartedRunner.getStatus()).toMatchObject({
      lastGlobalPosition: "4",
      outstandingEventCount: "0",
      state: "caught-up",
    });

    // Test-only reset of the v2 cursor and its applied rows re-derives the same
    // identities; replay invents nothing and never touches v1.
    getCheckpointStore(targetPool).delete(`${projectionName}:fulfillment:v2`);
    for (const ledgerKey of [...getApplicationStatusStore(targetPool).keys()]) {
      if (ledgerKey.startsWith(`${projectionName}:fulfillment:v2:`)) {
        getApplicationStatusStore(targetPool).delete(ledgerKey);
      }
    }
    const afterReset: string[] = [];
    await createV2Runner(afterReset).runOnce();
    expect(afterReset).toEqual(v2Retained);
    expect(getCheckpointStore(targetPool).get(`${projectionName}:fulfillment:v1`)).toBe("4");
    expect(v1Notified).toEqual(v1Retained);
  });

  it("resumes from the last saved checkpoint after a partial failure", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "inventory.item.created", { itemId: "rec_1" }),
      createStoredEvent("2", "inventory.item.created", { itemId: "rec_2" }),
    ]);

    const failingRunner = createSubscriptionRunner("marketplace", targetPool as never, sourcePool as never, {
      subscriptionName: "marketplace.inventory-supply-projection",
      sourceContextName: "inventory",
      projectionName: "marketplace-inventory-supply-projection",
      subscriptionVersion: 1,
      handlers: {
        "inventory.item.created": async (event) => {
          if (event.globalPosition === "2") {
            throw new Error("transient failure");
          }
        },
      },
      eventTypes: ["inventory.item.created"],
      errorPolicy: "global-strict",
      order: 10,
    });

    await expect(failingRunner.runOnce()).rejects.toThrow("transient failure");
    expect(getCheckpointStore(targetPool).get("marketplace-inventory-supply-projection:inventory:v1")).toBe("1");
    expect(getCheckpointWriteCountStore(targetPool).get("marketplace-inventory-supply-projection:inventory:v1")).toBe(
      1,
    );
    expect(
      targetQuery.mock.calls.filter(([sql]) => String(sql).includes("event_subscription_checkpoints:'")),
    ).toHaveLength(1);

    const resumedPositions: string[] = [];
    const resumedRunner = createSubscriptionRunner("marketplace", targetPool as never, sourcePool as never, {
      subscriptionName: "marketplace.inventory-supply-projection",
      sourceContextName: "inventory",
      projectionName: "marketplace-inventory-supply-projection",
      subscriptionVersion: 1,
      handlers: {
        "inventory.item.created": async (event) => {
          resumedPositions.push(event.globalPosition);
        },
      },
      eventTypes: ["inventory.item.created"],
      order: 10,
    });

    await resumedRunner.runOnce();
    expect(resumedPositions).toEqual(["2"]);
    expect(
      targetQuery.mock.calls.filter(([sql]) => String(sql).includes("event_subscription_checkpoints:'")),
    ).toHaveLength(2);
  });

  it("re-executes a whole batch individually after a transient mid-batch failure instead of replaying the recorded error", async () => {
    // Regression for issue #4751: a fan-out heavy event tripped the projection
    // transaction cap mid-batch. The batch fallback replayed the recorded
    // (transient) error against that event WITHOUT re-executing it, so every
    // pass ended in a runner failure and the projection never advanced. A
    // transient batch failure says nothing about the event it tripped on —
    // the batch's cumulative work blew the budget — so the fallback must
    // re-run each event in its own fresh transaction.
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.blueprint.published", { blueprintId: "bp_1" }),
      createStoredEvent("2", "catalog.blueprint.published", { blueprintId: "bp_heavy" }),
      createStoredEvent("3", "catalog.blueprint.published", { blueprintId: "bp_3" }),
    ]);

    const invocationsByPosition = new Map<string, number>();
    const runner = createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, {
      subscriptionName: "discovery.item-detail-projection",
      sourceContextName: "catalog",
      projectionName: "discovery-item-detail-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.blueprint.published": async (event) => {
          const invocations = (invocationsByPosition.get(event.globalPosition) ?? 0) + 1;
          invocationsByPosition.set(event.globalPosition, invocations);
          if (event.globalPosition === "2" && invocations === 1) {
            // The first (batch) attempt exceeds the projection transaction budget.
            throw Object.assign(new Error("Projection transaction exceeded 120000ms."), {
              projectionFailureKind: "transient",
            });
          }
        },
      },
      eventTypes: ["catalog.blueprint.published"],
    });
    const projectionKey = "discovery-item-detail-projection:catalog:v1";

    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 3, lastGlobalPosition: "3" });
    // The tripping event was re-executed with a fresh budget, not error-replayed.
    expect(invocationsByPosition.get("2")).toBe(2);
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_2`)).toBe("applied");
    expect(getCheckpointStore(targetPool).get(projectionKey)).toBe("3");
    expect(getBlockedStreamStore(targetPool).size).toBe(0);
    expect(getPoisonEventStore(targetPool).size).toBe(0);
  });

  it("treats retryable Postgres handler failures as transient without blocking the stream", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_retry" }, "catalog.item-cat_retry"),
    ]);

    let attempts = 0;
    const appliedPositions: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
          }
          appliedPositions.push(event.globalPosition);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });
    const projectionKey = "inventory-catalog-item-projection:catalog:v1";

    // A retryable failure during the batch attempt re-executes the event
    // individually in the same pass with a fresh transaction (issue #4751), so
    // one transient hiccup no longer costs a runner failure plus backoff.
    await expect(runner.runOnce()).resolves.toMatchObject({
      processed: 1,
      lastGlobalPosition: "1",
      state: "running",
      blockedStreams: 0,
      poisonEvents: 0,
    });
    expect(attempts).toBe(2);
    expect(getBlockedStreamStore(targetPool).size).toBe(0);
    expect(getPoisonEventStore(targetPool).size).toBe(0);
    expect(appliedPositions).toEqual(["1"]);
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("applied");
    expect(getCheckpointStore(targetPool).get(projectionKey)).toBe("1");
  });

  it("treats transient projection failures as retryable without blocking the stream", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_timeout" }, "catalog.item-cat_timeout"),
    ]);

    let attempts = 0;
    const appliedPositions: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error("Projection transaction exceeded 50ms."), {
              projectionFailureKind: "transient",
            });
          }
          appliedPositions.push(event.globalPosition);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });
    const projectionKey = "inventory-catalog-item-projection:catalog:v1";

    // A transient projection failure (e.g. the transaction budget guard) in
    // the batch attempt re-executes the event individually with a fresh
    // budget in the same pass (issue #4751) instead of replaying the recorded
    // error and failing the runner.
    await expect(runner.runOnce()).resolves.toMatchObject({
      processed: 1,
      lastGlobalPosition: "1",
      state: "running",
      blockedStreams: 0,
      poisonEvents: 0,
    });
    expect(attempts).toBe(2);
    expect(getBlockedStreamStore(targetPool).size).toBe(0);
    expect(getPoisonEventStore(targetPool).size).toBe(0);
    expect(appliedPositions).toEqual(["1"]);
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("applied");
    expect(getCheckpointStore(targetPool).get(projectionKey)).toBe("1");
  });

  it("keeps deterministic Postgres handler failures on the poison path", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_bad" }, "catalog.item-cat_bad"),
    ]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          throw Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505" });
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });
    const projectionKey = "inventory-catalog-item-projection:catalog:v1";

    await expect(runner.runOnce()).resolves.toMatchObject({
      processed: 1,
      lastGlobalPosition: "1",
      state: "degraded",
      blockedStreams: 1,
      poisonEvents: 1,
    });
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("poison");
    expect(getBlockedStreamStore(targetPool).get(`${projectionKey}:catalog.item-cat_bad`)).toBeDefined();
    expect(getPoisonEventStore(targetPool).has(`${projectionKey}:evt_1`)).toBe(true);
  });

  it("quarantines a single event that can never fit its transaction budget so the checkpoint advances", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_heavy" }, "catalog.item-cat_heavy"),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_heavy" }, "catalog.item-cat_heavy"),
    ]);

    let attempts = 0;
    const runner = createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, {
      subscriptionName: "discovery.catalog-detail-projection",
      sourceContextName: "catalog",
      projectionName: "discovery-item-detail-projection",
      subscriptionVersion: 1,
      // One-event transaction chunks (the discovery cascade projections) route
      // through the individual-apply path where the watchdog lives.
      checkpointBatchSize: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          attempts += 1;
          throw Object.assign(new Error("Projection transaction exceeded 120000ms."), {
            projectionFailureKind: "transient",
            projectionTransactionBudgetExceeded: true,
          });
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });
    const projectionKey = "discovery-item-detail-projection:catalog:v1";
    // The event has been stuck (first-claimed) well beyond the escalation budget.
    getApplicationAgeStore(targetPool).set(`${projectionKey}:evt_1`, 600_000);

    await expect(runner.runOnce()).resolves.toMatchObject({
      processed: 2,
      lastGlobalPosition: "2",
      state: "degraded",
      blockedStreams: 1,
      poisonEvents: 1,
    });
    // The stuck event is quarantined and its stream blocked; the second event on
    // that stream is deferred. Only the first event ran a handler attempt.
    expect(attempts).toBe(1);
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("poison");
    expect(getBlockedStreamStore(targetPool).get(`${projectionKey}:catalog.item-cat_heavy`)).toBeDefined();
    expect(getPoisonEventStore(targetPool).has(`${projectionKey}:evt_1`)).toBe(true);
    // Forward progress: the checkpoint advanced past the whole batch.
    expect(getCheckpointStore(targetPool).get(projectionKey)).toBe("2");
  });

  it("does not quarantine a budget overrun that has not been stuck beyond the escalation budget", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_slow" }, "catalog.item-cat_slow"),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_other" }, "catalog.item-cat_other"),
    ]);

    const runner = createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, {
      subscriptionName: "discovery.catalog-detail-projection",
      sourceContextName: "catalog",
      projectionName: "discovery-item-detail-projection",
      subscriptionVersion: 1,
      checkpointBatchSize: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          throw Object.assign(new Error("Projection transaction exceeded 120000ms."), {
            projectionFailureKind: "transient",
            projectionTransactionBudgetExceeded: true,
          });
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });
    const projectionKey = "discovery-item-detail-projection:catalog:v1";
    // Fresh event (age 0, default) — a one-off overrun must retry, not be parked.

    await expect(runner.runOnce()).rejects.toThrow(/Projection transaction exceeded/);
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("transient");
    expect(getBlockedStreamStore(targetPool).size).toBe(0);
    expect(getPoisonEventStore(targetPool).size).toBe(0);
  });

  it("blocks only the poisoned stream while continuing unrelated subscription streams", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_bad" }, "catalog.item-cat_bad"),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_good" }, "catalog.item-cat_good"),
      createStoredEvent("3", "catalog.catalog-item.published", { itemId: "cat_bad" }, "catalog.item-cat_bad"),
    ]);

    const seen: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          if (event.streamId === "catalog.item-cat_bad") {
            throw new Error("bad catalog item shape");
          }

          seen.push(`${event.streamId}:${event.globalPosition}`);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });

    await expect(runner.runOnce()).resolves.toMatchObject({
      processed: 3,
      lastGlobalPosition: "3",
      state: "degraded",
      blockedStreams: 1,
      poisonEvents: 1,
    });

    expect(seen).toEqual(["catalog.item-cat_good:2"]);
    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe("3");
    expect(
      getBlockedStreamStore(targetPool).get("inventory-catalog-item-projection:catalog:v1:catalog.item-cat_bad"),
    ).toMatchObject({
      deferredEventCount: 1,
      firstBlockedGlobalPosition: "1",
      lastSeenGlobalPosition: "3",
    });
  });

  it("retries one blocked subscription stream in stream-version order", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_bad" }, "catalog.item-cat_bad"),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_good" }, "catalog.item-cat_good"),
      createStoredEvent("3", "catalog.catalog-item.published", { itemId: "cat_bad" }, "catalog.item-cat_bad"),
    ]);

    let shouldFail = true;
    const seen: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          if (shouldFail && event.streamId === "catalog.item-cat_bad") {
            throw new Error("bad catalog item shape");
          }

          seen.push(`${event.streamId}:${event.globalPosition}`);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });

    await runner.runOnce();
    shouldFail = false;

    await expect(
      retryProjectionBlockedStream(
        {
          subscriptionRunners: [runner],
        },
        "inventory-catalog-item-projection:catalog:v1",
        "catalog.item-cat_bad",
      ),
    ).resolves.toMatchObject({
      state: "resolved",
      inspectedEvents: 2,
      appliedEvents: 2,
    });

    expect(seen).toEqual(["catalog.item-cat_good:2", "catalog.item-cat_bad:1", "catalog.item-cat_bad:3"]);
    expect(
      getBlockedStreamStore(targetPool).get("inventory-catalog-item-projection:catalog:v1:catalog.item-cat_bad"),
    ).toMatchObject({
      state: "resolved",
    });
  });

  it("blocked-stream-pager-entrypoints-acceptance-control", async () => {
    const expectedRequests = [
      { streamId: BLOCKED_STREAM_ID, fromVersion: 5, limit: 2 },
      { streamId: BLOCKED_STREAM_ID, fromVersion: 7, limit: 2 },
      { streamId: BLOCKED_STREAM_ID, fromVersion: 9, limit: 2 },
    ];
    const expectedAppliedVersions = [5, 6, 7, 8, 9];

    const direct = createBlockedStreamPagerScenario();
    await expect(direct.runner.retryBlockedStream(BLOCKED_STREAM_ID)).resolves.toMatchObject({
      state: "resolved",
      inspectedEvents: 5,
      appliedEvents: 5,
    });
    expect(readStreamCallsByPool.get(direct.sourcePool)).toEqual(expectedRequests);
    expect(direct.appliedVersions).toEqual(expectedAppliedVersions);

    const mounted = createBlockedStreamPagerScenario();
    await expect(
      retryProjectionBlockedStream(
        { subscriptionRunners: [mounted.runner] },
        BLOCKED_STREAM_PROJECTION_KEY,
        BLOCKED_STREAM_ID,
      ),
    ).resolves.toMatchObject({ state: "resolved", inspectedEvents: 5, appliedEvents: 5 });
    expect(readStreamCallsByPool.get(mounted.sourcePool)).toEqual(expectedRequests);
    expect(mounted.appliedVersions).toEqual(expectedAppliedVersions);
    await expect(
      retryProjectionBlockedStream(
        { subscriptionRunners: [mounted.runner] },
        "missing-projection:catalog:v1",
        BLOCKED_STREAM_ID,
      ),
    ).rejects.toThrow("Runtime is missing subscription runner 'missing-projection:catalog:v1'");

    const local = createBlockedStreamPagerScenario({ local: true });
    await expect(
      retryLocalProjectionBlockedStream(
        "catalog",
        local.sourcePool as never,
        local.projectionHandlerSet,
        BLOCKED_STREAM_ID,
      ),
    ).resolves.toMatchObject({ state: "resolved", inspectedEvents: 5, appliedEvents: 5 });
    expect(readStreamCallsByPool.get(local.sourcePool)).toEqual(expectedRequests);
    expect(local.appliedVersions).toEqual(expectedAppliedVersions);

    const ignoresLimit = createBlockedStreamPagerScenario();
    ignoreReadStreamLimitByPool.add(ignoresLimit.sourcePool);
    await expect(ignoresLimit.runner.retryBlockedStream(BLOCKED_STREAM_ID)).resolves.toMatchObject({
      state: "resolved",
      inspectedEvents: 5,
      appliedEvents: 5,
    });
    expect(ignoresLimit.appliedVersions).toEqual(expectedAppliedVersions);
    expect(readStreamCallsByPool.get(ignoresLimit.sourcePool)).toEqual([
      { streamId: BLOCKED_STREAM_ID, fromVersion: 5, limit: 2 },
      { streamId: BLOCKED_STREAM_ID, fromVersion: 10, limit: 2 },
    ]);
    expect(readStreamCallsByPool.get(ignoresLimit.sourcePool)).not.toEqual(expectedRequests);

    const subscriptionsSource = readFileSync(path.join(REPO_ROOT, SUBSCRIPTIONS_PATH), "utf8");
    const owningTestSource = readFileSync(path.join(REPO_ROOT, PAGER_CONTRACT_TEST_PATH), "utf8");
    const candidateFiles = new Map([[PAGER_CONTRACT_TEST_PATH, owningTestSource]]);
    const candidate = inspectPagerContract(subscriptionsSource, candidateFiles);
    expect(candidate.errors).toEqual([]);
    expect(candidate.siteId).toBe(PAGER_SITE_ID);
    expect(candidate.trace).toEqual({ requests: [5, 7], inspectedEvents: 3 });

    const droppedIncrementSource = subscriptionsSource.replace(
      "fromVersion = event.streamVersion + 1;",
      "fromVersion = event.streamVersion;",
    );
    const droppedIncrement = inspectPagerContract(droppedIncrementSource, candidateFiles);
    expect(droppedIncrement.errors).not.toEqual([]);
    expect(droppedIncrement.trace).toEqual({ requests: [5, 6, 7], inspectedEvents: 5 });

    const withoutPointer = inspectPagerContract(
      subscriptionsSource.replace(`// ${PAGER_CONTRACT_POINTER}\n`, ""),
      candidateFiles,
    );
    expect(withoutPointer.errors).not.toEqual([]);
    expect(withoutPointer.siteId).toBe(PAGER_SITE_ID);

    const pointerMutants = [
      "infrastructure/bounded-context-runtime/missing.test.ts",
      "infrastructure/platform-runtime/worker.test.ts",
      "../outside.test.ts",
      "scripts/blocked-stream-pager.test.mjs",
      "infrastructure/bounded-context-runtime/.*\\.test\\.ts",
      "infrastructure/bounded-context-runtime/subscriptions.ts:698",
      "future-use",
    ];
    for (const pointerTarget of pointerMutants) {
      const mutant = subscriptionsSource.replace(PAGER_CONTRACT_TEST_PATH, pointerTarget);
      expect(inspectPagerContract(mutant, candidateFiles).errors, pointerTarget).not.toEqual([]);
    }

    const duplicatePointer = subscriptionsSource.replace(
      `// ${PAGER_CONTRACT_POINTER}`,
      `// ${PAGER_CONTRACT_POINTER}\n          // ${PAGER_CONTRACT_POINTER}`,
    );
    expect(inspectPagerContract(duplicatePointer, candidateFiles).errors).not.toEqual([]);
    expect(
      inspectPagerContract(
        subscriptionsSource,
        new Map([
          [PAGER_CONTRACT_TEST_PATH, owningTestSource.replace(PAGER_SITE_ID, `${SUBSCRIPTIONS_PATH}#readStream#3`)],
        ]),
      ).errors,
    ).not.toEqual([]);
    expect(
      inspectPagerContract(
        subscriptionsSource.replace('state: "already-resolved"', 'state: "already_resolved"'),
        candidateFiles,
      ).errors,
    ).not.toEqual([]);

    expect(trackedProductionCallers("retryProjectionBlockedStream")).toEqual([
      "infrastructure/platform-runtime/worker.ts",
    ]);
    expect(trackedProductionCallers("retryLocalProjectionBlockedStream")).toEqual([
      "bounded-contexts/catalog/features/reference-data/api/seed.ts",
    ]);
    expect(reExportsFromSubscriptions()).toEqual(
      expect.arrayContaining(["retryLocalProjectionBlockedStream", "retryProjectionBlockedStream"]),
    );
  });

  it("resumes an aborted blocked-stream retry from per-event progress instead of re-applying", async () => {
    // #4611 AC2: a long blocked-stream retry commits each event in its own
    // transaction and records it in the application ledger, so an operation
    // aborted mid-stream (e.g. by the execution deadline) resumes from the last
    // applied event on the next attempt rather than re-applying from scratch.
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const streamId = "catalog.item-cat_bad";
    const projectionKey = "inventory-catalog-item-projection:catalog:v1";
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_bad" }, streamId),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_bad" }, streamId),
    ]);
    getBlockedStreamStore(targetPool).set(`${projectionKey}:${streamId}`, {
      projectionKey,
      streamId,
      firstBlockedGlobalPosition: "1",
      firstBlockedStreamVersion: 1,
      lastSeenGlobalPosition: "2",
      deferredEventCount: 0,
      state: "blocked",
    });

    const seen: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      // One event per batch so the retry loop reaches a between-events lease
      // checkpoint after the first event commits.
      batchSize: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          seen.push(`${event.streamId}:${event.globalPosition}`);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });

    const appliedCount = () =>
      [...getApplicationStatusStore(targetPool)].filter(
        ([key, status]) => key.startsWith(`${projectionKey}:`) && status === "applied",
      ).length;
    // Abort once the first event has committed as applied — the next
    // top-of-batch lease check trips, leaving the second event untouched.
    const abortingContext = {
      throwIfLeaseLost: () => {
        if (appliedCount() >= 1) {
          throw new Error("Lost lease during blocked-stream retry.");
        }
      },
    };

    await expect(
      retryProjectionBlockedStream({ subscriptionRunners: [runner] }, projectionKey, streamId, abortingContext),
    ).rejects.toThrow(/Lost lease during blocked-stream retry/);

    // Exactly the first event was applied and durably recorded before the abort.
    expect(seen).toEqual(["catalog.item-cat_bad:1"]);
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("applied");
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_2`)).not.toBe("applied");

    // Resume: the already-applied first event is skipped (its handler is not
    // re-invoked), only the second event is applied, and the stream resolves.
    await expect(
      retryProjectionBlockedStream({ subscriptionRunners: [runner] }, projectionKey, streamId),
    ).resolves.toMatchObject({
      state: "resolved",
      appliedEvents: 2,
    });

    expect(seen).toEqual(["catalog.item-cat_bad:1", "catalog.item-cat_bad:2"]);
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_2`)).toBe("applied");
    expect(getBlockedStreamStore(targetPool).get(`${projectionKey}:${streamId}`)).toMatchObject({
      state: "resolved",
    });
  });

  it("retries blocked streams with the currently supplied handler code", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_fixed" }, "catalog.item-cat_fixed"),
    ]);

    const failingRunner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          throw new Error("old handler failure");
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });
    const projectionKey = "inventory-catalog-item-projection:catalog:v1";

    await failingRunner.runOnce();

    const seen: string[] = [];
    const currentRunner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          seen.push(`${event.streamId}:${event.globalPosition}`);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });

    await expect(
      retryProjectionBlockedStream(
        {
          subscriptionRunners: [currentRunner],
        },
        projectionKey,
        "catalog.item-cat_fixed",
      ),
    ).resolves.toMatchObject({
      state: "resolved",
      inspectedEvents: 1,
      appliedEvents: 1,
    });

    expect(seen).toEqual(["catalog.item-cat_fixed:1"]);
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("applied");
  });

  it("keeps retry-blocked transient projection failures retriable instead of re-poisoning", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_timeout" }, "catalog.item-cat_timeout"),
    ]);

    const projectionKey = "inventory-catalog-item-projection:catalog:v1";
    let nextError: Error = new Error("bad catalog item shape");
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          throw nextError;
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });

    await runner.runOnce();
    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("poison");
    const initialPoisonInsertCount = targetQuery.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT INTO event_projection_poison_events"),
    ).length;
    expect(initialPoisonInsertCount).toBe(1);

    nextError = Object.assign(new Error("Projection transaction exceeded 50ms."), {
      projectionFailureKind: "transient",
    });

    await expect(
      retryProjectionBlockedStream(
        {
          subscriptionRunners: [runner],
        },
        projectionKey,
        "catalog.item-cat_timeout",
      ),
    ).resolves.toMatchObject({
      state: "still-blocked",
      inspectedEvents: 1,
      appliedEvents: 0,
      errorMessage: "Projection transaction exceeded 50ms.",
    });

    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("transient");
    expect(
      targetQuery.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO event_projection_poison_events")),
    ).toHaveLength(initialPoisonInsertCount);
  });

  it("keeps retry-blocked deterministic failures on the poison path", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_bad" }, "catalog.item-cat_bad"),
    ]);

    const projectionKey = "inventory-catalog-item-projection:catalog:v1";
    let nextError = new Error("bad catalog item shape");
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          throw nextError;
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });

    await runner.runOnce();
    const initialPoisonInsertCount = targetQuery.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT INTO event_projection_poison_events"),
    ).length;
    expect(initialPoisonInsertCount).toBe(1);

    nextError = new Error("still bad catalog item shape");

    await expect(
      retryProjectionBlockedStream(
        {
          subscriptionRunners: [runner],
        },
        projectionKey,
        "catalog.item-cat_bad",
      ),
    ).resolves.toMatchObject({
      state: "still-blocked",
      inspectedEvents: 1,
      appliedEvents: 0,
      errorMessage: "still bad catalog item shape",
    });

    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("poison");
    expect(
      targetQuery.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO event_projection_poison_events")),
    ).toHaveLength(initialPoisonInsertCount + 1);
  });

  it("treats normalized append failures as transient on first-pass applies", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_append" }, "catalog.item-cat_append"),
    ]);

    const appendFailure = Object.assign(new Error("Failed to append events to Postgres event store."), {
      code: "infrastructure_failure",
      details: { cause: "connection terminated unexpectedly" },
    });
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          throw appendFailure;
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });
    const projectionKey = "inventory-catalog-item-projection:catalog:v1";

    await expect(runner.runOnce()).rejects.toThrow("Failed to append events to Postgres event store.");

    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("transient");
    expect(getBlockedStreamStore(targetPool).size).toBe(0);
    expect(getPoisonEventStore(targetPool).size).toBe(0);
  });

  it("keeps retry-blocked normalized append failures transient instead of re-poisoning", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_append" }, "catalog.item-cat_append"),
    ]);

    const projectionKey = "inventory-catalog-item-projection:catalog:v1";
    let nextError: Error = new Error("bad catalog item shape");
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          throw nextError;
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });

    await runner.runOnce();
    const initialPoisonInsertCount = targetQuery.mock.calls.filter(([sql]) =>
      String(sql).includes("INSERT INTO event_projection_poison_events"),
    ).length;
    expect(initialPoisonInsertCount).toBe(1);

    nextError = Object.assign(new Error("Failed to append events to Postgres event store."), {
      code: "infrastructure_failure",
      details: { cause: "connection terminated unexpectedly" },
    });

    await expect(
      retryProjectionBlockedStream(
        {
          subscriptionRunners: [runner],
        },
        projectionKey,
        "catalog.item-cat_append",
      ),
    ).resolves.toMatchObject({
      state: "still-blocked",
      inspectedEvents: 1,
      appliedEvents: 0,
      errorMessage: "Failed to append events to Postgres event store.",
    });

    expect(getApplicationStatusStore(targetPool).get(`${projectionKey}:evt_1`)).toBe("transient");
    expect(
      targetQuery.mock.calls.filter(([sql]) => String(sql).includes("INSERT INTO event_projection_poison_events")),
    ).toHaveLength(initialPoisonInsertCount);
  });

  it("reports outstanding event counts from checkpoint to source head", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" }),
      createStoredEvent("3", "catalog.catalog-item.published", { itemId: "cat_3" }),
    ]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
    });
    const [group] = createProjectionGroupRuntime(
      "inventory",
      targetPool,
      [
        {
          projectionName: "inventory-catalog-item-projection",
          sourceContextNames: ["catalog"],
          ownedTables: ["inventory_catalog_items"],
          resetStrategy: "replay-only",
          requiredDuringBootstrap: true,
        },
      ],
      [runner],
    );

    await runner.refreshStatus();
    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "0",
      sourceHeadGlobalPosition: "3",
      outstandingEventCount: "3",
    });
    expect(group.getStatus()).toMatchObject({
      outstandingEventCount: "3",
      caughtUp: false,
    });

    await runner.runOnce();
    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "3",
      sourceHeadGlobalPosition: "3",
      outstandingEventCount: "0",
    });

    sourceEventsByPool.set(sourcePool, [
      ...(sourceEventsByPool.get(sourcePool) ?? []),
      createStoredEvent("4", "catalog.catalog-item.published", { itemId: "cat_4" }),
    ]);
    const summary = summarizeProjectionReplayStatuses(
      await refreshProjectionGroupStatuses({ projectionGroups: [group] }),
    );

    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "3",
      sourceHeadGlobalPosition: "4",
      outstandingEventCount: "1",
    });
    expect(summary).toMatchObject({
      status: "degraded",
      outstandingEventCount: "1",
      contexts: [
        expect.objectContaining({
          contextName: "inventory",
          outstandingEventCount: "1",
        }),
      ],
    });
  });

  it("shares a source head read through the run context cache", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const sourceQuery = vi.spyOn(sourcePool, "query");
    sourceHeadByPool.set(sourcePool, "5");
    const firstRunner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection-a",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection-a",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });
    const secondRunner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection-b",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection-b",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });
    const context = {
      sourceHeadGlobalPositionCache: new Map<string, Promise<string>>(),
    } as never;

    await Promise.all([firstRunner.runOnce(context), secondRunner.runOnce(context)]);

    expect(sourceQuery.mock.calls.filter(([sql]) => String(sql).includes("pg_sequence_last_value"))).toHaveLength(1);
  });

  it.each([false, true])(
    "zero-source-first-checkpoint (forced=%s) is durable and steady runs are inert",
    async (settleIdleCheckpoints) => {
      const sourcePool = createMockPool();
      const targetPool = createMockPool();
      const handler = vi.fn(async () => undefined);
      const subscription = {
        subscriptionName: "synthetic.first-checkpoint",
        sourceContextName: "source",
        projectionName: "synthetic-first-checkpoint",
        subscriptionVersion: 1,
        handlers: { "source.recorded": handler },
        eventTypes: ["source.recorded"],
      };
      const createRunner = () =>
        createSubscriptionRunner("target", targetPool as never, sourcePool as never, subscription);
      const runner = createRunner();
      await expect(runner.runOnce({ settleIdleCheckpoints })).resolves.toMatchObject({
        processed: 0,
        lastGlobalPosition: "0",
      });
      expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("0");
      expect(runner.getStatus().initialized).toBe(true);
      expect((await runner.refreshStatus()).initialized).toBe(true);
      const restarted = createRunner();
      expect((await restarted.refreshStatus()).initialized).toBe(true);
      await runner.runOnce({ settleIdleCheckpoints });
      await restarted.runOnce({ settleIdleCheckpoints });
      expect(getCheckpointWriteCountStore(targetPool).get(runner.checkpointKey)).toBe(1);
      expect(getApplicationStatusStore(targetPool).size).toBe(0);
      expect(handler).not.toHaveBeenCalled();
      sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "source.recorded", {})]);
      await runner.runOnce();
      await restarted.runOnce();
      expect(handler).toHaveBeenCalledTimes(1);
      expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("1");
    },
  );

  it("reset-throttled-first-checkpoint persists before same-runner initialization", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceHeadByPool.set(sourcePool, "5");
    const handler = vi.fn(async () => undefined);
    const runner = createSubscriptionRunner("target", targetPool as never, sourcePool as never, {
      subscriptionName: "synthetic.reset-first-checkpoint",
      sourceContextName: "source",
      projectionName: "synthetic-reset-first-checkpoint",
      subscriptionVersion: 1,
      handlers: { "source.recorded": handler },
      eventTypes: ["source.recorded"],
    });
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      await runner.runOnce();
      expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("5");
      await runner.reset();
      expect(getCheckpointStore(targetPool).has(runner.checkpointKey)).toBe(false);
      expect(runner.getStatus().initialized).toBe(false);
      await expect(runner.runOnce()).resolves.toMatchObject({ processed: 0, lastGlobalPosition: "5" });
      expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("5");
      expect(getCheckpointWriteCountStore(targetPool).get(runner.checkpointKey)).toBe(2);
      expect(runner.getStatus().initialized).toBe(true);
      expect((await runner.refreshStatus()).initialized).toBe(true);
      expect(handler).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it("first idle save waits for durability and cannot certify an appended event observed by refresh", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const handler = vi.fn(async () => undefined);
    const runner = createSubscriptionRunner("target", targetPool as never, sourcePool as never, {
      subscriptionName: "synthetic.idle-barrier",
      sourceContextName: "source",
      projectionName: "synthetic-idle-barrier",
      subscriptionVersion: 1,
      handlers: { "source.recorded": handler },
      eventTypes: ["source.recorded"],
    });
    const barrier = createPassBarrier();
    const query = targetPool.query.bind(targetPool);
    vi.spyOn(targetPool, "query").mockImplementation(async (sql, params) => {
      if (String(sql).includes("WITH saved_checkpoint AS")) await barrier.wait();
      return query(sql, params);
    });
    const pass = runner.runOnce();
    try {
      await barrier.entered;
      expect(runner.getStatus().initialized).toBe(false);
      expect(getCheckpointStore(targetPool).has(runner.checkpointKey)).toBe(false);
      sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "source.recorded", {})]);
      await runner.refreshStatus();
    } finally {
      barrier.release();
    }
    await expect(pass).resolves.toMatchObject({ processed: 0, lastGlobalPosition: "0" });
    expect(runner.getStatus()).toMatchObject({ initialized: true, outstandingEventCount: "1" });
    expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("0");
    expect(handler).not.toHaveBeenCalled();
    await runner.runOnce();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it.each(["read", "save"])("first checkpoint %s failure cannot initialize and retry converges", async (stage) => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const runner = createSubscriptionRunner("target", targetPool as never, sourcePool as never, {
      subscriptionName: "synthetic.failure",
      sourceContextName: "source",
      projectionName: "synthetic-failure",
      subscriptionVersion: 1,
      handlers: { "source.recorded": async () => undefined },
      eventTypes: ["source.recorded"],
    });
    const query = targetPool.query.bind(targetPool);
    const spy = vi.spyOn(targetPool, "query").mockImplementation(async (sql, params) => {
      if (String(sql).includes(stage === "read" ? "recovery_global_position" : "WITH saved_checkpoint AS")) {
        throw new Error(`synthetic ${stage} failure`);
      }
      return query(sql, params);
    });
    await expect(runner.runOnce()).rejects.toThrow(`synthetic ${stage} failure`);
    expect(runner.getStatus()).toMatchObject({ initialized: false, state: "error" });
    expect(getCheckpointStore(targetPool).has(runner.checkpointKey)).toBe(false);
    spy.mockRestore();
    await runner.runOnce();
    expect(runner.getStatus().initialized).toBe(true);
    expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("0");
  });

  it("restores a missing zero marker without rewriting the idle checkpoint", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const runner = createSubscriptionRunner("target", targetPool as never, sourcePool as never, {
      subscriptionName: "synthetic.retained-zero",
      sourceContextName: "source",
      projectionName: "synthetic-retained-zero",
      subscriptionVersion: 1,
      handlers: { "source.recorded": async () => undefined },
      eventTypes: ["source.recorded"],
    });
    await runner.runOnce();
    expect(runner.getStatus().initialized).toBe(true);
    const query = targetPool.query.bind(targetPool);
    let marker: "0" | null = null;
    const querySpy = vi.spyOn(targetPool, "query").mockImplementation(async (sql, params) => {
      if (String(sql).includes("recovery_global_position")) {
        return { rows: [{ last_global_position: "0", recovery_global_position: marker }] };
      }
      if (String(sql).startsWith("INSERT INTO event_projection_recovery_markers")) {
        expect(params).toEqual([runner.checkpointKey]);
        marker = "0";
        return { rows: [] };
      }
      return query(sql, params);
    });
    await expect(runner.runOnce()).resolves.toMatchObject({
      processed: 0,
      lastGlobalPosition: "0",
      state: "caught-up",
    });
    expect(runner.getStatus()).toMatchObject({ initialized: true, recoveryRequired: false });
    expect(getCheckpointWriteCountStore(targetPool).get(runner.checkpointKey)).toBe(1);
    expect(marker).toBe("0");
    await runner.runOnce();
    expect(
      querySpy.mock.calls.filter(([sql]) => String(sql).startsWith("INSERT INTO event_projection_recovery_markers")),
    ).toHaveLength(1);
  });

  it.each([1, 2])("first partial cascade stays uninitialized and pinned (batch=%s)", async (eventCount) => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(
      sourcePool,
      Array.from({ length: eventCount }, (_, i) => createStoredEvent(String(i + 1), "source.recorded", {})),
    );
    const applied: string[] = [];
    const runner = createSubscriptionRunner("target", targetPool as never, sourcePool as never, {
      subscriptionName: "synthetic.cascade",
      sourceContextName: "source",
      projectionName: "synthetic-cascade",
      subscriptionVersion: 1,
      checkpointBatchSize: 1,
      projectionCascadeChunkSize: 1,
      handlers: {
        "source.recorded": async () => {
          await runBoundedProjectionCascade(["a", "b"], async (ids) => {
            applied.push(...ids);
          });
        },
      },
      eventTypes: ["source.recorded"],
    });
    await expect(runner.runOnce()).resolves.toMatchObject({ processed: 1, lastGlobalPosition: "0" });
    expect(applied).toEqual(["a"]);
    expect(getCheckpointStore(targetPool).has(runner.checkpointKey)).toBe(false);
    expect(runner.getStatus().initialized).toBe(false);
    await runner.runOnce();
    expect(applied.slice(0, 2)).toEqual(["a", "b"]);
    expect(getCheckpointStore(targetPool).get(runner.checkpointKey)).toBe("1");
    expect(runner.getStatus().initialized).toBe(true);
  });

  it("rate-limits durable checkpoint fast-forward for idle unrelated source advances", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceHeadByPool.set(sourcePool, "1");
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });

    await runner.runOnce();
    sourceHeadByPool.set(sourcePool, "2");
    await runner.runOnce();

    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe("1");
    expect(getCheckpointWriteCountStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe(1);
    expect(
      targetQuery.mock.calls.filter(([sql]) => String(sql).includes("event_subscription_checkpoints:'")),
    ).toHaveLength(1);
    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "2",
      sourceHeadGlobalPosition: "2",
      outstandingEventCount: "0",
      state: "caught-up",
    });

    await runner.runOnce({ settleIdleCheckpoints: true });
    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe("2");
    expect(getCheckpointWriteCountStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe(2);
    expect(
      targetQuery.mock.calls.filter(([sql]) => String(sql).includes("event_subscription_checkpoints:'")),
    ).toHaveLength(2);
  });

  it("passes subscription filters to readAll and advances past irrelevant source tail", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "marketplace.listing.created", { listingId: "lst_1" }, "marketplace.listing-lst_1"),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_1" }, "catalog.item-cat_1"),
      createStoredEvent("3", "pricing.price.changed", { itemId: "cat_1" }, "pricing.item-cat_1"),
    ]);

    const seenPositions: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          seenPositions.push(event.globalPosition);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
      batchSize: 100,
    });

    await runner.runOnce();

    expect(getReadAllCalls(sourcePool)).toEqual([
      {
        afterGlobalPosition: "0",
        limit: 100,
        eventTypes: ["catalog.catalog-item.published"],
        streamPrefixes: ["catalog.item-"],
      },
    ]);
    expect(seenPositions).toEqual(["2"]);
    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe("3");
    expect(getCheckpointWriteCountStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe(2);
    expect(
      targetQuery.mock.calls.filter(([sql]) => String(sql).includes("event_subscription_checkpoints:'")),
    ).toHaveLength(2);
    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "3",
      sourceHeadGlobalPosition: "3",
      outstandingEventCount: "0",
      state: "caught-up",
    });
  });

  it("writes checkpoints by configured chunks instead of every applied event", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" }),
      createStoredEvent("3", "catalog.catalog-item.published", { itemId: "cat_3" }),
      createStoredEvent("4", "catalog.catalog-item.published", { itemId: "cat_4" }),
      createStoredEvent("5", "catalog.catalog-item.published", { itemId: "cat_5" }),
    ]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
      batchSize: 100,
      checkpointBatchSize: 2,
    });

    await runner.runOnce();

    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe("5");
    expect(getCheckpointWriteCountStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe(3);
  });

  it("batch-applies clean events with bounded ledger and blocked-stream queries", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }, "catalog.item-cat_1"),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" }, "catalog.item-cat_2"),
      createStoredEvent("3", "catalog.catalog-item.published", { itemId: "cat_3" }, "catalog.item-cat_3"),
      createStoredEvent("4", "catalog.catalog-item.published", { itemId: "cat_4" }, "catalog.item-cat_4"),
      createStoredEvent("5", "catalog.catalog-item.published", { itemId: "cat_5" }, "catalog.item-cat_5"),
    ]);
    const handler = vi.fn(async () => undefined);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": handler,
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
    });

    await runner.runOnce();

    const targetSql = targetQuery.mock.calls.map(([sql]) => String(sql));
    expect(getReadAllCalls(sourcePool)[0]).toMatchObject({ limit: 100 });
    expect(handler).toHaveBeenCalledTimes(5);
    expect(targetSql.filter((sql) => sql === "BEGIN")).toHaveLength(2);
    expect(targetSql.filter((sql) => sql === "COMMIT")).toHaveLength(2);
    expect(targetSql.filter((sql) => sql.includes("INSERT INTO event_subscription_applications"))).toHaveLength(1);
    expect(
      targetSql.filter((sql) => sql.includes("SELECT event_id, status") && sql.includes("FOR UPDATE")),
    ).toHaveLength(1);
    expect(targetSql.filter((sql) => sql.includes("UPDATE event_subscription_applications"))).toHaveLength(2);
    expect(
      targetSql.filter(
        (sql) => sql.includes("FROM event_projection_blocked_streams") && sql.includes("stream_id = ANY"),
      ),
    ).toHaveLength(1);
    expect(
      targetSql.filter(
        (sql) => sql.includes("FROM event_projection_blocked_streams") && sql.includes("stream_id = $2"),
      ),
    ).toHaveLength(0);
    expect(getCheckpointWriteCountStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe(1);
    expect(targetSql.filter((sql) => sql.includes("INSERT INTO event_subscription_checkpoints"))).toHaveLength(1);
    expect(targetSql.filter((sql) => sql.includes("event_subscription_checkpoints:'"))).toHaveLength(1);
  });

  it("reads fewer events at a time when one of them may be large, unless it sets its own page", async () => {
    const firstPage = async (
      subscription: Readonly<{ handled: readonly string[]; eventTypes?: readonly string[]; batchSize?: number }>,
    ) => {
      const sourcePool = createMockPool();
      const runner = createSubscriptionRunner("settlement", createMockPool() as never, sourcePool as never, {
        subscriptionName: "settlement.order-projection",
        sourceContextName: "ordering",
        projectionName: "settlement-order-projection",
        subscriptionVersion: 1,
        handlers: Object.fromEntries(subscription.handled.map((eventType) => [eventType, async () => undefined])),
        ...(subscription.eventTypes ? { eventTypes: subscription.eventTypes } : {}),
        ...(subscription.batchSize === undefined ? {} : { batchSize: subscription.batchSize }),
      });
      await runner.runOnce();
      return { limit: getReadAllCalls(sourcePool)[0]?.limit, checkpointBatchSize: runner.checkpointBatchSize };
    };
    const small = "ordering.order.shipped";
    const large = "ordering.order.created";

    expect(await firstPage({ handled: [small], eventTypes: [small] })).toEqual({
      limit: 100,
      checkpointBatchSize: 100,
    });
    // Checkpoints are saved as often as before: after every page, and within one only as configured.
    expect(await firstPage({ handled: [large], eventTypes: [small, large] })).toEqual({
      limit: 20,
      checkpointBatchSize: 100,
    });
    expect(await firstPage({ handled: [small, large] })).toMatchObject({ limit: 20 });
    // No handler and no type reads every type of the source.
    expect(await firstPage({ handled: [] })).toMatchObject({ limit: 20 });
    expect(await firstPage({ handled: [], eventTypes: [] })).toMatchObject({ limit: 20 });
    expect(await firstPage({ handled: [large], batchSize: 100 })).toMatchObject({ limit: 100 });
    expect(await firstPage({ handled: [small], batchSize: 7 })).toEqual({ limit: 7, checkpointBatchSize: 7 });
  });

  it.each([
    ["before", 21],
    ["on", 20],
    ["after", 19],
  ])("applies every event once when a page ends %s a large event", async (_where, largeAt) => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const key = "settlement-order-projection:ordering:v1";
    const largePayload = { lines: "x".repeat(1024 * 1024 - 12) };
    sourceEventsByPool.set(sourcePool, [
      ...Array.from({ length: 41 }, (_, index) => {
        const position = index + 1;
        return position === largeAt
          ? createStoredEvent(String(position), "ordering.order.created", largePayload, `ordering.order-${position}`)
          : createStoredEvent(String(position), "ordering.order.shipped", {}, `ordering.order-${position}`);
      }),
      // An event the subscription does not read: only a page that is not full may pass over it.
      createStoredEvent("42", "ordering.order.noted", {}, "ordering.order-42"),
    ]);
    const seen: string[] = [];
    const record = async (event: { globalPosition: string }) => {
      seen.push(event.globalPosition);
    };
    const runner = createSubscriptionRunner("settlement", targetPool as never, sourcePool as never, {
      subscriptionName: "settlement.order-projection",
      sourceContextName: "ordering",
      projectionName: "settlement-order-projection",
      subscriptionVersion: 1,
      handlers: { "ordering.order.created": record, "ordering.order.shipped": record },
    });

    const passes = [await runner.runOnce(), await runner.runOnce(), await runner.runOnce()];

    expect(passes.map((pass) => [pass.processed, pass.lastGlobalPosition])).toEqual([
      [20, "20"],
      [20, "40"],
      [1, "42"],
    ]);
    expect(getReadAllCalls(sourcePool).map((read) => [read.afterGlobalPosition, read.limit])).toEqual([
      ["0", 20],
      ["20", 20],
      ["40", 20],
    ]);
    expect(seen).toEqual(Array.from({ length: 41 }, (_, index) => String(index + 1)));
    expect(getCheckpointStore(targetPool).get(key)).toBe("42");
    expect(runner.getStatus()).toMatchObject({
      lastGlobalPosition: "42",
      outstandingEventCount: "0",
      state: "caught-up",
    });
  });

  it("uses checkpoint batch size as the projection transaction chunk boundary", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }, "catalog.item-cat_1"),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" }, "catalog.item-cat_2"),
    ]);
    const handler = vi.fn(async () => undefined);

    const runner = createSubscriptionRunner("discovery", targetPool as never, sourcePool as never, {
      subscriptionName: "discovery.catalog-search-projection",
      sourceContextName: "catalog",
      projectionName: "discovery-search-item-projection",
      subscriptionVersion: 5,
      handlers: {
        "catalog.catalog-item.published": handler,
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
      batchSize: 100,
      checkpointBatchSize: 1,
    });

    await runner.runOnce();

    const targetSql = targetQuery.mock.calls.map(([sql]) => String(sql));
    expect(handler).toHaveBeenCalledTimes(2);
    expect(targetSql.filter((sql) => sql === "BEGIN")).toHaveLength(4);
    expect(targetSql.filter((sql) => sql === "COMMIT")).toHaveLength(4);
    expect(targetSql.filter((sql) => sql.includes("INSERT INTO event_subscription_applications"))).toHaveLength(2);
    expect(targetSql.filter((sql) => sql.includes("INSERT INTO event_subscription_checkpoints"))).toHaveLength(2);
    expect(targetSql.filter((sql) => sql.includes("event_subscription_checkpoints:'"))).toHaveLength(2);
    expect(getCheckpointWriteCountStore(targetPool).get("discovery-search-item-projection:catalog:v5")).toBe(2);
  });

  it("records outputs through individual completion for a single pending reaction event", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }, "catalog.item-cat_1"),
    ]);
    const handler = vi.fn(async () => undefined);

    const runner = createSubscriptionRunner("ordering", targetPool as never, sourcePool as never, {
      subscriptionName: "ordering.catalog-command-reaction",
      handlerKind: "reaction",
      sourceContextName: "catalog",
      projectionName: "ordering-catalog-command-reaction",
      reactionName: "ordering-catalog-command-reaction",
      subscriptionVersion: 1,
      handlers: { "catalog.catalog-item.published": handler },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
      batchSize: 100,
      checkpointBatchSize: 100,
    });

    await runner.runOnce();

    const completionSql = targetQuery.mock.calls
      .filter(
        ([sql, params]) =>
          String(sql).includes("UPDATE event_subscription_applications") &&
          (String(sql).includes("SET status = 'applied'") || params?.[2] === "applied"),
      )
      .map(([sql]) => String(sql));
    expect(handler).toHaveBeenCalledTimes(1);
    expect(completionSql).toHaveLength(1);
    expect(completionSql[0]).toContain("output_global_positions");
    expect(completionSql[0]).not.toContain("event_id = ANY($2::text[])");
  });

  it("applies reaction handlers one event per transaction even when configured for larger checkpoints", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const targetQuery = vi.spyOn(targetPool, "query");
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }, "catalog.item-cat_1"),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" }, "catalog.item-cat_2"),
      createStoredEvent("3", "catalog.catalog-item.published", { itemId: "cat_3" }, "catalog.item-cat_3"),
    ]);
    const handler = vi.fn(async () => undefined);

    const runner = createSubscriptionRunner("ordering", targetPool as never, sourcePool as never, {
      subscriptionName: "ordering.catalog-command-reaction",
      handlerKind: "reaction",
      sourceContextName: "catalog",
      projectionName: "ordering-catalog-command-reaction",
      reactionName: "ordering-catalog-command-reaction",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": handler,
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
      batchSize: 100,
      checkpointBatchSize: 100,
    });

    await runner.runOnce();

    const targetSql = targetQuery.mock.calls.map(([sql]) => String(sql));
    expect(handler).toHaveBeenCalledTimes(3);
    expect(targetSql.filter((sql) => sql === "BEGIN")).toHaveLength(6);
    expect(targetSql.filter((sql) => sql === "COMMIT")).toHaveLength(6);
    expect(targetSql.filter((sql) => sql.includes("INSERT INTO event_subscription_applications"))).toHaveLength(3);
    expect(targetSql.filter((sql) => sql.includes("INSERT INTO event_subscription_checkpoints"))).toHaveLength(3);
    expect(targetSql.filter((sql) => sql.includes("event_subscription_checkpoints:'"))).toHaveLength(3);
    expect(
      targetSql.filter((sql) => sql.includes("SELECT event_id, status") && sql.includes("FOR UPDATE")),
    ).toHaveLength(0);
    expect(getCheckpointStore(targetPool).get("ordering-catalog-command-reaction:catalog:v1")).toBe("3");
    expect(getCheckpointWriteCountStore(targetPool).get("ordering-catalog-command-reaction:catalog:v1")).toBe(3);
  });

  it("does not fall back to per-event apply when batch preflight fails", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const originalTargetQuery = targetPool.query.bind(targetPool);
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }, "catalog.item-cat_1"),
    ]);
    const handler = vi.fn(async () => undefined);
    vi.spyOn(targetPool, "query").mockImplementation(async (sql, params) => {
      if (String(sql).includes("FROM event_projection_blocked_streams") && String(sql).includes("stream_id = ANY")) {
        throw new Error("blocked stream preflight unavailable");
      }

      return originalTargetQuery(sql, params);
    });

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": handler,
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
      batchSize: 100,
    });

    await expect(runner.runOnce()).rejects.toThrow("blocked stream preflight unavailable");
    expect(handler).not.toHaveBeenCalled();
    expect(getApplicationStatusStore(targetPool).size).toBe(0);
    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBeUndefined();
  });

  it("skips already applied subscription events through the application ledger", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" }),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_2" }),
    ]);
    getApplicationStatusStore(targetPool).set("inventory-catalog-item-projection:catalog:v1:evt_1", "applied");

    const seenPositions: string[] = [];
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          seenPositions.push(event.globalPosition);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      batchSize: 100,
    });

    await runner.runOnce();

    expect(seenPositions).toEqual(["2"]);
    expect(getApplicationStatusStore(targetPool).get("inventory-catalog-item-projection:catalog:v1:evt_1")).toBe(
      "applied",
    );
    expect(getApplicationStatusStore(targetPool).get("inventory-catalog-item-projection:catalog:v1:evt_2")).toBe(
      "applied",
    );
    expect(getCheckpointStore(targetPool).get("inventory-catalog-item-projection:catalog:v1")).toBe("2");
  });

  it("falls back to per-event isolation when a batch handler fails", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_good_1" }, "catalog.item-cat_good_1"),
      createStoredEvent("2", "catalog.catalog-item.published", { itemId: "cat_bad" }, "catalog.item-cat_bad"),
      createStoredEvent("3", "catalog.catalog-item.published", { itemId: "cat_good_2" }, "catalog.item-cat_good_2"),
    ]);
    const attemptsByPosition = new Map<string, number>();

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (event) => {
          attemptsByPosition.set(event.globalPosition, (attemptsByPosition.get(event.globalPosition) ?? 0) + 1);
          if (event.globalPosition === "2") {
            throw new Error("bad catalog item shape");
          }
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
      streamPrefixes: ["catalog.item-"],
      batchSize: 100,
    });

    await expect(runner.runOnce()).resolves.toMatchObject({
      processed: 3,
      lastGlobalPosition: "3",
      state: "degraded",
      blockedStreams: 1,
      poisonEvents: 1,
    });

    expect(attemptsByPosition).toEqual(
      new Map([
        ["1", 2],
        ["2", 1],
        ["3", 1],
      ]),
    );
    expect(getApplicationStatusStore(targetPool).get("inventory-catalog-item-projection:catalog:v1:evt_1")).toBe(
      "applied",
    );
    expect(getApplicationStatusStore(targetPool).get("inventory-catalog-item-projection:catalog:v1:evt_2")).toBe(
      "poison",
    );
    expect(getApplicationStatusStore(targetPool).get("inventory-catalog-item-projection:catalog:v1:evt_3")).toBe(
      "applied",
    );
    expect(
      getBlockedStreamStore(targetPool).get("inventory-catalog-item-projection:catalog:v1:catalog.item-cat_bad"),
    ).toMatchObject({
      firstBlockedGlobalPosition: "2",
      lastSeenGlobalPosition: "2",
    });
    expect(getPoisonEventStore(targetPool).has("inventory-catalog-item-projection:catalog:v1:evt_2")).toBe(true);
  });

  it("passes a transaction-scoped db handle to subscription handlers before marking events applied", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const observedDbHandles: unknown[] = [];
    sourceEventsByPool.set(sourcePool, [createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_1" })]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async (_event, context) => {
          observedDbHandles.push(context?.db);
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
    });

    await runner.runOnce();

    const [observedDb] = observedDbHandles as Array<{ query?: unknown; connect?: unknown }>;
    expect(observedDbHandles).toHaveLength(1);
    expect(observedDb).not.toBe(targetPool);
    expect(observedDb?.query).toEqual(expect.any(Function));
    expect(observedDb?.connect).toBeUndefined();
    expect(getApplicationStatusStore(targetPool).get("inventory-catalog-item-projection:catalog:v1:evt_1")).toBe(
      "applied",
    );
  });

  it("compacts applied subscription ledger rows from scheduled maintenance", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_old" }),
      createStoredEvent("10001", "catalog.catalog-item.published", { itemId: "cat_boundary" }),
      createStoredEvent("10002", "catalog.catalog-item.published", { itemId: "cat_recent" }),
    ]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
      batchSize: 100,
    });

    await runner.runOnce();
    await compactRuntimeSubscriptionLedgers({
      mountedContexts: [
        {
          contextName: "inventory",
          module: {} as never,
          services: {},
          pool: targetPool as never,
          projectionHandlerSets: [],
        },
      ],
      subscriptionRunners: [runner],
    });

    const applicationStore = getApplicationStatusStore(targetPool);
    expect(applicationStore.get("inventory-catalog-item-projection:catalog:v1:evt_1")).toBeUndefined();
    expect(applicationStore.get("inventory-catalog-item-projection:catalog:v1:evt_10001")).toBe("applied");
    expect(applicationStore.get("inventory-catalog-item-projection:catalog:v1:evt_10002")).toBe("applied");
  });

  it("summarizes subscription ledger metrics by projection key", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => undefined,
      },
      eventTypes: ["catalog.catalog-item.published"],
    });
    const projectionKey = "inventory-catalog-item-projection:catalog:v1";
    getApplicationStatusStore(targetPool).set(`${projectionKey}:evt_1`, "applied");
    getApplicationStatusStore(targetPool).set(`${projectionKey}:evt_2`, "poison");

    await expect(
      summarizeRuntimeSubscriptionLedgers({
        mountedContexts: [
          {
            contextName: "inventory",
            module: {} as unknown as BcApiModule,
            services: {},
            pool: targetPool as never,
            projectionHandlerSets: [],
          },
        ],
        subscriptionRunners: [runner],
      }),
    ).resolves.toEqual([
      {
        projectionKey,
        targetContextName: "inventory",
        appliedRows: "1",
        startedRows: "0",
        poisonRows: "1",
        transientRows: "0",
        oldestStartedAt: null,
      },
    ]);
  });

  it("lists blocked stream details for operator projection views", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    sourceEventsByPool.set(sourcePool, [
      createStoredEvent("1", "catalog.catalog-item.published", { itemId: "cat_bad" }, "catalog.item-cat_bad"),
    ]);

    const runner = createSubscriptionRunner("inventory", targetPool as never, sourcePool as never, {
      subscriptionName: "inventory.catalog-item-projection",
      sourceContextName: "catalog",
      projectionName: "inventory-catalog-item-projection",
      subscriptionVersion: 1,
      handlers: {
        "catalog.catalog-item.published": async () => {
          throw new Error("bad catalog item shape");
        },
      },
      eventTypes: ["catalog.catalog-item.published"],
    });

    await runner.runOnce();

    await expect(
      listProjectionBlockedStreamDetails(
        {
          mountedContexts: [
            {
              contextName: "inventory",
              module: {} as unknown as BcApiModule,
              services: {},
              pool: targetPool as never,
              projectionHandlerSets: [],
            },
          ],
          subscriptionRunners: [runner],
        },
        "inventory-catalog-item-projection:catalog:v1",
      ),
    ).resolves.toMatchObject({
      projectionKey: "inventory-catalog-item-projection:catalog:v1",
      blockedStreams: [
        {
          streamId: "catalog.item-cat_bad",
        },
      ],
    });
  });

  it("lists blocked stream details for dotted projection group keys", async () => {
    const sourcePool = createMockPool();
    const targetPool = createMockPool();
    const runner = createSubscriptionRunner("checkout", targetPool as never, sourcePool as never, {
      subscriptionName: "checkout.checkout.session-projection",
      sourceContextName: "checkout",
      projectionName: "checkout.session-projection",
      subscriptionVersion: 1,
      handlers: {
        "checkout.session.updated": async () => undefined,
      },
      eventTypes: ["checkout.session.updated"],
    });
    const checkpointKey = "checkout.session-projection:checkout:v1";
    getBlockedStreamStore(targetPool).set(`${checkpointKey}:checkout.session-1`, {
      projectionKey: checkpointKey,
      streamId: "checkout.session-1",
      firstBlockedGlobalPosition: "7",
      firstBlockedStreamVersion: 2,
      lastSeenGlobalPosition: "9",
      deferredEventCount: 1,
      state: "blocked",
    });

    await expect(
      listProjectionBlockedStreamDetails(
        {
          mountedContexts: [
            {
              contextName: "checkout",
              module: {} as unknown as BcApiModule,
              services: {},
              pool: targetPool as never,
              projectionHandlerSets: [],
            },
          ],
          subscriptionRunners: [runner],
        },
        "checkout.checkout.session-projection",
      ),
    ).resolves.toMatchObject({
      projectionKey: "checkout.checkout.session-projection",
      blockedStreams: [
        {
          projectionKey: checkpointKey,
          streamId: "checkout.session-1",
        },
      ],
    });
  });
});

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const SUBSCRIPTIONS_PATH = "infrastructure/bounded-context-runtime/subscriptions.ts";
const PAGER_CONTRACT_TEST_PATH = "infrastructure/bounded-context-runtime/subscription-runner.test.ts";
const PAGER_SITE_ID = "infrastructure/bounded-context-runtime/subscriptions.ts#readStream#2";
const PAGER_CONTRACT_POINTER = `@stream-read-contract ${PAGER_CONTRACT_TEST_PATH}`;
const PAGER_BASELINE_SHA256 = "8420513f9a5fa3f93dc2fb34c34f96332f6731b693f0727eb8a3e87be07f49e1";
const BLOCKED_STREAM_ID = "catalog.item-cat_pager_acceptance";
const BLOCKED_STREAM_PROJECTION_NAME = "pager-acceptance-projection";
const BLOCKED_STREAM_PROJECTION_KEY = `${BLOCKED_STREAM_PROJECTION_NAME}:catalog:v1`;

type TsNode = Parameters<typeof ts.forEachChild>[0];
type TsSourceFile = ReturnType<typeof ts.createSourceFile>;

function createBlockedStreamPagerScenario(options: Readonly<{ local?: boolean }> = {}) {
  const sourcePool = createMockPool();
  const targetPool = options.local ? sourcePool : createMockPool();
  const appliedVersions: number[] = [];
  const projectionHandlerSet = {
    projectionName: BLOCKED_STREAM_PROJECTION_NAME,
    handlers: {
      "catalog.catalog-item.published": async (event: { streamVersion: number }) => {
        appliedVersions.push(event.streamVersion);
      },
    },
    eventTypes: ["catalog.catalog-item.published"],
    streamPrefixes: ["catalog.item-"],
    batchSize: 2,
  };

  sourceEventsByPool.set(
    sourcePool,
    [5, 6, 7, 8, 9].map((version) =>
      createStoredEvent(
        String(version),
        "catalog.catalog-item.published",
        { itemId: "cat_pager_acceptance" },
        BLOCKED_STREAM_ID,
      ),
    ),
  );
  getBlockedStreamStore(targetPool).set(`${BLOCKED_STREAM_PROJECTION_KEY}:${BLOCKED_STREAM_ID}`, {
    projectionKey: BLOCKED_STREAM_PROJECTION_KEY,
    streamId: BLOCKED_STREAM_ID,
    firstBlockedGlobalPosition: "5",
    firstBlockedStreamVersion: 5,
    lastSeenGlobalPosition: "9",
    deferredEventCount: 4,
    state: "blocked",
  });

  const runner = createSubscriptionRunner("catalog", targetPool as never, sourcePool as never, {
    subscriptionName: `catalog.${BLOCKED_STREAM_PROJECTION_NAME}`,
    sourceContextName: "catalog",
    projectionName: BLOCKED_STREAM_PROJECTION_NAME,
    subscriptionVersion: 1,
    handlers: projectionHandlerSet.handlers,
    eventTypes: projectionHandlerSet.eventTypes,
    streamPrefixes: projectionHandlerSet.streamPrefixes,
    batchSize: projectionHandlerSet.batchSize,
  });

  return { appliedVersions, projectionHandlerSet, runner, sourcePool, targetPool };
}

function parseTypeScript(relativePath: string, source: string): TsSourceFile {
  return ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function collectNodes(sourceFile: TsSourceFile, predicate: (node: TsNode) => boolean): TsNode[] {
  const nodes: TsNode[] = [];
  const visit = (node: TsNode): void => {
    if (predicate(node)) {
      nodes.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return nodes;
}

function isNamedProperty(node: TsNode, name: string): boolean {
  return (
    ts.isPropertyAssignment(node) &&
    (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
    node.name.text === name
  );
}

function isReadStreamCall(node: TsNode): boolean {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "readStream"
  );
}

function enclosingVariableStatement(node: TsNode): TsNode | null {
  for (let current: TsNode | undefined = node; current; current = current.parent) {
    if (ts.isVariableStatement(current)) {
      return current;
    }
  }
  return null;
}

function countOccurrences(source: string, token: string): number {
  let count = 0;
  let offset = 0;
  while ((offset = source.indexOf(token, offset)) >= 0) {
    count += 1;
    offset += token.length;
  }
  return count;
}

function pagerTrace(
  sourceFile: TsSourceFile,
  pagerNode: TsNode,
): Readonly<{ requests: number[]; inspectedEvents: number }> {
  const cursorAssignments = collectNodes(sourceFile, (node) => {
    if (node.pos < pagerNode.pos || node.end > pagerNode.end || !ts.isBinaryExpression(node)) {
      return false;
    }
    return (
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left) &&
      node.left.text === "fromVersion"
    );
  }).filter(ts.isBinaryExpression);
  const cursorExpression = cursorAssignments.at(-1)?.right;
  const advancesByOne = Boolean(
    cursorExpression &&
    ts.isBinaryExpression(cursorExpression) &&
    cursorExpression.operatorToken.kind === ts.SyntaxKind.PlusToken &&
    ts.isNumericLiteral(cursorExpression.right) &&
    cursorExpression.right.text === "1",
  );
  const repeatsBoundary = Boolean(
    cursorExpression &&
    ts.isPropertyAccessExpression(cursorExpression) &&
    cursorExpression.name.text === "streamVersion",
  );
  if (!advancesByOne && !repeatsBoundary) {
    return { requests: [], inspectedEvents: 0 };
  }

  const history = [5, 6, 7];
  const requests: number[] = [];
  let inspectedEvents = 0;
  let fromVersion = 5;
  for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
    requests.push(fromVersion);
    const page = history.filter((version) => version >= fromVersion).slice(0, 2);
    if (page.length === 0) {
      break;
    }
    for (const version of page) {
      fromVersion = advancesByOne ? version + 1 : version;
      inspectedEvents += 1;
    }
    if (page.length < 2) {
      break;
    }
  }
  return { requests, inspectedEvents };
}

function inspectPagerContract(
  subscriptionsSource: string,
  files: ReadonlyMap<string, string>,
): Readonly<{
  errors: string[];
  siteId: string | null;
  trace: Readonly<{ requests: number[]; inspectedEvents: number }>;
}> {
  const errors: string[] = [];
  const sourceFile = parseTypeScript(SUBSCRIPTIONS_PATH, subscriptionsSource);
  const pagers = collectNodes(sourceFile, (node) => isNamedProperty(node, "retryBlockedStream"));
  if (pagers.length !== 1) {
    return {
      errors: [`expected one retryBlockedStream property, found ${pagers.length}`],
      siteId: null,
      trace: { requests: [], inspectedEvents: 0 },
    };
  }

  const pager = pagers[0];
  const pagerSource = pager.getText(sourceFile).replaceAll("\r\n", "\n");
  const pointerLine = `          // ${PAGER_CONTRACT_POINTER}\n`;
  const pointerCount = countOccurrences(pagerSource, "@stream-read-contract");
  if (pointerCount !== 1) {
    errors.push(`expected one pager pointer, found ${pointerCount}`);
  }
  if (!pagerSource.includes(pointerLine)) {
    errors.push("pager pointer must use the exact owning-test path and comment grammar");
  }
  const executableBaseline = pagerSource.replace(pointerLine, "");
  const executableHash = createHash("sha256").update(executableBaseline).digest("hex");
  if (executableHash !== PAGER_BASELINE_SHA256) {
    errors.push("pager source differs from the bound executable baseline outside the one pointer comment");
  }

  const allReadStreamCalls = collectNodes(sourceFile, isReadStreamCall);
  const pagerReadStreamCalls = allReadStreamCalls.filter((node) => node.pos >= pager.pos && node.end <= pager.end);
  if (pagerReadStreamCalls.length !== 1) {
    errors.push(`expected one pager readStream call, found ${pagerReadStreamCalls.length}`);
  }
  const pagerCall = pagerReadStreamCalls[0];
  const siteIndex = pagerCall ? allReadStreamCalls.indexOf(pagerCall) + 1 : 0;
  const siteId = siteIndex > 0 ? `${SUBSCRIPTIONS_PATH}#readStream#${siteIndex}` : null;
  if (siteId !== PAGER_SITE_ID) {
    errors.push(`unexpected pager site id '${siteId ?? "missing"}'`);
  }

  const statement = pagerCall ? enclosingVariableStatement(pagerCall) : null;
  if (!statement || countOccurrences(statement.getText(sourceFile), "@stream-read-contract") !== 1) {
    errors.push("pointer must occur exactly once inside the readStream variable statement");
  }

  const owningTestAbsolute = path.resolve(REPO_ROOT, PAGER_CONTRACT_TEST_PATH);
  const owningWorkspace = path.resolve(REPO_ROOT, "infrastructure/bounded-context-runtime");
  const relativeToWorkspace = path.relative(owningWorkspace, owningTestAbsolute);
  if (relativeToWorkspace.startsWith("..") || path.isAbsolute(relativeToWorkspace)) {
    errors.push("pointer target must resolve inside the owning bounded-context-runtime workspace");
  }
  const owningTest = files.get(PAGER_CONTRACT_TEST_PATH);
  if (!owningTest) {
    errors.push("pointer target does not exist in the supplied tracked-source fixture");
  } else if (!owningTest.includes(PAGER_SITE_ID)) {
    errors.push("owning test does not contain the literal pager site id");
  }

  return { errors, siteId, trace: pagerTrace(sourceFile, pager) };
}

function trackedProductionCallers(targetName: string): string[] {
  const files = execFileSync("git", ["grep", "-l", "-z", "-F", targetName, "--", "*.ts"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    windowsHide: true,
  })
    .split("\0")
    .filter(Boolean)
    .map((relativePath) => relativePath.replaceAll("\\", "/"))
    .filter(
      (relativePath) =>
        !relativePath.endsWith(".test.ts") && !relativePath.endsWith(".d.ts") && !relativePath.includes("/tests/"),
    );

  return files
    .filter((relativePath) => {
      const sourceFile = parseTypeScript(relativePath, readFileSync(path.join(REPO_ROOT, relativePath), "utf8"));
      return (
        collectNodes(
          sourceFile,
          (node) =>
            ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === targetName,
        ).length > 0
      );
    })
    .sort();
}

function reExportsFromSubscriptions(): string[] {
  const relativePath = "infrastructure/bounded-context-runtime/index.ts";
  const sourceFile = parseTypeScript(relativePath, readFileSync(path.join(REPO_ROOT, relativePath), "utf8"));
  return collectNodes(sourceFile, (node) => ts.isExportDeclaration(node))
    .filter(ts.isExportDeclaration)
    .filter(
      (declaration) =>
        declaration.moduleSpecifier &&
        ts.isStringLiteral(declaration.moduleSpecifier) &&
        declaration.moduleSpecifier.text === "./subscriptions" &&
        declaration.exportClause &&
        ts.isNamedExports(declaration.exportClause),
    )
    .flatMap((declaration) =>
      declaration.exportClause && ts.isNamedExports(declaration.exportClause)
        ? declaration.exportClause.elements.map((element) => element.name.text)
        : [],
    );
}
