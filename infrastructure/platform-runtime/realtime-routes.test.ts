import { describe, expect, it } from "vitest";
import {
  authorizeRealtimeTopics,
  createRealtimeStatusSnapshot,
  createRealtimeRoutes,
  createInMemoryRealtimeStreamLimiter,
  inspectRealtimeTopicNormalization,
  matchesRealtimeTopicPattern,
  parseRealtimeTopics,
  selectRealtimeStoresForTopics,
} from "./realtime";
import { decodeRealtimeCursor, encodeRealtimeCursor } from "./realtime-cursor";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const actor = {
  sessionId: "sess_1",
  tenantId: "tenant_1",
  userId: "user_1",
  accountId: "account_1",
  membershipId: "member_1",
  roleKey: "manager",
  permissions: ["listings.view", "offers.view"],
};

async function readSseTextUntil(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  predicate: (text: string) => boolean,
  maxReads = 5,
): Promise<string> {
  const decoder = new TextDecoder();
  let text = "";
  for (let index = 0; index < maxReads; index += 1) {
    const chunk = await reader.read();
    if (chunk.value) {
      text += decoder.decode(chunk.value);
    }
    if (predicate(text) || chunk.done) {
      return text;
    }
  }

  return text;
}

describe("realtime topic authorization", () => {
  it("allows anonymous public marketplace topics", () => {
    expect(
      authorizeRealtimeTopics(["public:market", "item:item_1", "listing:listing_1", "public-account:account_1"], null),
    ).toEqual(["item:item_1", "listing:listing_1", "public-account:account_1", "public:market"]);
  });

  it("allows signed-in account topics for the current account and permissions", () => {
    expect(authorizeRealtimeTopics(["account:account_1:listings", "account:account_1:offers"], actor)).toEqual([
      "account:account_1:listings",
      "account:account_1:offers",
    ]);
  });

  it("rejects anonymous account topics", () => {
    expect(authorizeRealtimeTopics(["account:account_1:listings"], null)).toBeNull();
  });

  it("rejects signed-in account topics without matching permissions", () => {
    expect(
      authorizeRealtimeTopics(["account:account_1:offers"], {
        ...actor,
        permissions: ["listings.view"],
      }),
    ).toBeNull();
  });

  it("requires both offers.view and listings.view for the seller Offer Match topic", () => {
    expect(authorizeRealtimeTopics(["account:account_1:offer-matches"], actor)).toEqual([
      "account:account_1:offer-matches",
    ]);
    expect(
      authorizeRealtimeTopics(["account:account_1:offer-matches"], { ...actor, permissions: ["offers.view"] }),
    ).toBeNull();
    expect(
      authorizeRealtimeTopics(["account:account_1:offer-matches"], { ...actor, permissions: ["listings.view"] }),
    ).toBeNull();
    expect(authorizeRealtimeTopics(["account:account_1:offers"], { ...actor, permissions: ["offers.view"] })).toEqual([
      "account:account_1:offers",
    ]);
  });

  it("rejects mixed unauthorized topics", () => {
    expect(authorizeRealtimeTopics(["public:market", "account:other_account:listings"], actor)).toBeNull();
  });

  it("rejects malformed and oversized topic requests before authorization", () => {
    expect(authorizeRealtimeTopics(["item:"], null)).toBeNull();
    expect(authorizeRealtimeTopics(["item:item_1:extra"], null)).toBeNull();
    expect(
      authorizeRealtimeTopics(
        Array.from({ length: 17 }, (_, index) => `item:item_${index}`),
        null,
      ),
    ).toBeNull();
  });
});

describe("realtime SSE routes", () => {
  it.each(["resolveActor", "context-head read", "acquire"] as const)(
    "releases the lease when aborted during %s before response headers",
    async (pendingAwait) => {
      const entered = deferred();
      const resume = deferred();
      const limiter = createInMemoryRealtimeStreamLimiter();
      const opened: unknown[] = [];
      const closed: unknown[] = [];
      let acquisitions = 0;
      const pause = async () => {
        entered.resolve();
        await resume.promise;
      };
      const app = createRealtimeRoutes({
        stores: [
          {
            contextName: "discovery",
            db: {
              query: async () => {
                if (pendingAwait === "context-head read") await pause();
                return { rows: [] };
              },
            },
          },
        ],
        resolveActor: async () => {
          if (pendingAwait === "resolveActor") await pause();
          return actor;
        },
        streamLimiter: {
          ...limiter,
          acquire: async (request) => {
            acquisitions += 1;
            if (pendingAwait === "acquire") await pause();
            return limiter.acquire(request);
          },
        },
        observer: {
          connectionOpened: (event) => opened.push(event),
          connectionClosed: (event) => closed.push(event),
        },
      });
      const abort = new AbortController();
      const responsePromise = app.request("/public/events?topic=public%3Amarket", { signal: abort.signal });
      await entered.promise;
      abort.abort();
      resume.resolve();
      const response = await responsePromise;
      try {
        expect(limiter.activeConnectionCount?.()).toBe(0);
        expect(acquisitions).toBe(pendingAwait === "acquire" ? 1 : 0);
        expect(opened).toEqual([]);
        expect(closed).toEqual([]);
      } finally {
        await response.body?.cancel();
      }
    },
  );

  it("releases the lease and pairs connection observers after the first heartbeat is cancelled", async () => {
    const limiter = createInMemoryRealtimeStreamLimiter();
    const opened: unknown[] = [];
    const closed: unknown[] = [];
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db: { query: async () => ({ rows: [] }) } }],
      resolveActor: async () => actor,
      streamLimiter: limiter,
      observer: {
        connectionOpened: (event) => opened.push(event),
        connectionClosed: (event) => closed.push(event),
      },
    });
    const abort = new AbortController();
    const response = await app.request("/public/events?topic=public%3Amarket", { signal: abort.signal });
    const reader = response.body!.getReader();
    try {
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain("event: heartbeat");
      expect(limiter.activeConnectionCount?.()).toBe(1);
      expect(opened).toHaveLength(1);
      expect(closed).toEqual([]);
    } finally {
      await reader.cancel();
      abort.abort();
    }
    await expect.poll(() => limiter.activeConnectionCount?.()).toBe(0);
    await expect
      .poll(() => closed)
      .toEqual([expect.objectContaining({ connectionKey: "account:account_1", activeConnectionCount: 0 })]);
    expect(opened).toEqual([expect.objectContaining({ connectionKey: "account:account_1" })]);
  });

  it("ends the stream when its lease is lost, so the page connects again", async () => {
    const limiter = createInMemoryRealtimeStreamLimiter();
    const lost = new AbortController();
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db: { query: async () => ({ rows: [] }) } }],
      resolveActor: async () => actor,
      streamLimiter: {
        ...limiter,
        acquire: async (request) => {
          const lease = await limiter.acquire(request);
          return lease && { ...lease, lost: lost.signal };
        },
      },
    });
    const abort = new AbortController();
    const response = await app.request("/public/events?topic=public%3Amarket", { signal: abort.signal });
    const reader = response.body!.getReader();
    try {
      await reader.read();
      lost.abort();
      while (!(await reader.read()).done) {
        // A frame sent before the end.
      }
      await expect.poll(() => limiter.activeConnectionCount?.()).toBe(0);
    } finally {
      abort.abort();
      await reader.cancel();
    }
  });

  it("ends the stream and reports the error when its release fails", async () => {
    const limiter = createInMemoryRealtimeStreamLimiter();
    const lost = new AbortController();
    const error = new Error("control plane unavailable");
    const errors: unknown[] = [];
    const closed: unknown[] = [];
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db: { query: async () => ({ rows: [] }) } }],
      resolveActor: async () => actor,
      streamLimiter: {
        ...limiter,
        acquire: async (request) => {
          const lease = await limiter.acquire(request);
          return lease && { ...lease, lost: lost.signal, release: () => Promise.reject(error) };
        },
      },
      observer: { streamError: (event) => errors.push(event.error), connectionClosed: (event) => closed.push(event) },
    });
    const response = await app.request("/public/events?topic=public%3Amarket");
    const reader = response.body!.getReader();
    await reader.read();
    lost.abort();
    while (!(await reader.read()).done) {
      // A frame sent before the end.
    }
    await expect.poll(() => closed).toHaveLength(1);
    expect(errors).toEqual([error]);
  });

  it("rejects new streams while the process is draining", async () => {
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db: { query: async () => ({ rows: [] }) } }],
      resolveActor: async () => null,
      isDraining: () => true,
    });

    const response = await app.request("/public/events?topic=public%3Amarket");

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "process_draining",
        message: "Process is draining for shutdown.",
      },
    });
  });

  it("rejects streams that exceed active connection limits", async () => {
    const rejected: unknown[] = [];
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db: { query: async () => ({ rows: [] }) } }],
      resolveActor: async () => null,
      resourceLimits: {
        maxActiveStreams: 0,
      },
      observer: {
        authorizationRejected: (event) => rejected.push(event),
      },
    });

    const response = await app.request("/public/events?topic=public%3Amarket");

    expect(response.status).toBe(429);
    expect(rejected).toEqual([
      expect.objectContaining({
        reason: "resource-limit",
      }),
    ]);
  });

  it("rejects mixed public and forbidden account topics at the SSE boundary", async () => {
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db: { query: async () => ({ rows: [] }) } }],
      resolveActor: async () => null,
    });

    const response = await app.request("/public/events?topic=public%3Amarket&topic=account%3Aaccount_1%3Aoffers");

    expect(response.status).toBe(403);
  });

  it("exposes public and account endpoint aliases with route-family guards", async () => {
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db: { query: async () => ({ rows: [] }) } }],
      resolveActor: async () => actor,
    });

    await expect(app.request("/public/events?topic=account%3Aaccount_1%3Aoffers")).resolves.toHaveProperty(
      "status",
      403,
    );
    await expect(app.request("/account/events?topic=public%3Amarket")).resolves.toHaveProperty("status", 403);
  });

  it("reports topic normalization diagnostics before authorization", async () => {
    const diagnostics: unknown[] = [];
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db: { query: async () => ({ rows: [] }) } }],
      resolveActor: async () => null,
      observer: {
        topicNormalizationAdjusted: (event) => diagnostics.push(event),
      },
    });

    const response = await app.request(
      "/public/events?topic=%20&topic=public%3Amarket&topic=public%3Amarket&topic=nope",
    );

    expect(response.status).toBe(403);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        normalizedTopics: ["nope", "public:market"],
        diagnostic: expect.objectContaining({
          blankCount: 1,
          duplicateCount: 1,
          invalidCount: 1,
          requestedCount: 4,
          normalizedCount: 2,
        }),
      }),
    ]);
  });

  it("reconnects from Last-Event-ID and streams the next retained patch", async () => {
    const queryParams: (readonly unknown[])[] = [];
    const sentMessages: unknown[] = [];
    const db = {
      query: async (sql: string, params?: readonly unknown[]) => {
        if (params) {
          queryParams.push(params);
        }

        if (sql.includes("DELETE FROM realtime_projection_outbox")) {
          return { rows: [] };
        }

        if (sql.includes("pruned_through_outbox_id")) {
          return { rows: [{ pruned_through_outbox_id: "0" }] };
        }

        if (sql.includes("SELECT outbox.outbox_id AS outbox_id, outbox.payload")) {
          return {
            rows: [
              {
                outbox_id: "2",
                payload: {
                  kind: "projection.patch",
                  context: "discovery",
                  projection: "discovery-market-projection",
                  topics: ["public:market"],
                  changes: [
                    {
                      op: "summary",
                      entity: "discovery.marketSummary",
                      id: "item_1",
                      value: { active_listing_count: 1 },
                    },
                  ],
                },
              },
            ],
          };
        }

        if (sql.includes("FROM unnest")) {
          return { rows: [{ topic: "public:market", lag: "0" }] };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db }],
      resolveActor: async () => null,
      pollIntervalMs: 60_000,
      observer: {
        messageSent: (event) => sentMessages.push(event),
      },
    });
    const abort = new AbortController();

    const response = await app.request("/public/events?topic=public%3Amarket", {
      headers: {
        "Last-Event-ID": encodeRealtimeCursor({ discovery: "1" }),
      },
      signal: abort.signal,
    });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();

    const text = await readSseTextUntil(reader!, (value) => value.includes("event: projection.patch"));
    abort.abort();
    await reader!.cancel();
    await reader!.closed.catch(() => undefined);

    expect(response.status).toBe(200);
    expect(queryParams).toContainEqual(["1", ["public:market"], 100]);
    expect(text).toContain(`id: ${encodeRealtimeCursor({ discovery: "2" })}`);
    expect(text).toContain("event: projection.patch");
    expect(text).toContain('"entity":"discovery.marketSummary"');
    expect(sentMessages).toEqual([
      expect.objectContaining({
        contextName: "discovery",
        payloadBytes: expect.any(Number),
      }),
    ]);
  });

  it("starts fresh subscriptions at the current context head instead of replaying retained history", async () => {
    const app = createRealtimeRoutes({
      stores: [
        {
          contextName: "discovery",
          db: {
            query: async (sql: string) => {
              if (sql.includes("MAX(outbox_id)")) {
                return { rows: [{ head: "42" }] };
              }

              return { rows: [] };
            },
          },
        },
      ],
      resolveActor: async () => null,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
    });
    const abort = new AbortController();

    const response = await app.request("/public/events?topic=public%3Amarket", {
      signal: abort.signal,
    });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();

    const text = await readSseTextUntil(reader!, (value) => value.includes("event: heartbeat"), 1);
    abort.abort();
    await reader!.cancel();

    expect(response.status).toBe(200);
    expect(text).toContain(`id: ${encodeRealtimeCursor({ discovery: "42" })}`);
  });

  it("treats malformed Last-Event-ID as an empty cursor", async () => {
    const queryParams: (readonly unknown[])[] = [];
    const db = {
      query: async (sql: string, params?: readonly unknown[]) => {
        if (params) {
          queryParams.push(params);
        }

        if (sql.includes("DELETE FROM realtime_projection_outbox")) {
          return { rows: [] };
        }

        if (sql.includes("MAX(outbox_id)")) {
          return { rows: [{ head: "0" }] };
        }

        if (sql.includes("SELECT outbox.outbox_id AS outbox_id, outbox.payload")) {
          return { rows: [] };
        }

        if (sql.includes("FROM unnest")) {
          return { rows: [{ topic: "public:market", lag: "0" }] };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db }],
      resolveActor: async () => null,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 0,
    });
    const abort = new AbortController();

    const response = await app.request("/public/events?topic=public%3Amarket", {
      headers: {
        "Last-Event-ID": "not-a-cursor",
      },
      signal: abort.signal,
    });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();

    await readSseTextUntil(reader!, () =>
      queryParams.some((params) => JSON.stringify(params) === JSON.stringify(["0", ["public:market"], 100])),
    );
    abort.abort();
    await reader!.cancel();

    expect(response.status).toBe(200);
    expect(queryParams).toContainEqual(["0", ["public:market"], 100]);
  });

  it("applies per-topic-family replay budgets", async () => {
    const queryParams: (readonly unknown[])[] = [];
    const db = {
      query: async (sql: string, params?: readonly unknown[]) => {
        if (params) {
          queryParams.push(params);
        }

        if (sql.includes("DELETE FROM realtime_projection_outbox")) {
          return { rows: [] };
        }

        if (sql.includes("MAX(outbox_id)")) {
          return { rows: [{ head: "0" }] };
        }

        if (sql.includes("SELECT outbox.outbox_id AS outbox_id, outbox.payload")) {
          return { rows: [] };
        }

        if (sql.includes("FROM unnest")) {
          return { rows: [{ topic: "public:market", lag: "0" }] };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db }],
      resolveActor: async () => null,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 0,
      topicFamilyBudgets: [{ family: "public", batchSize: 7 }],
    });
    const abort = new AbortController();

    const response = await app.request("/public/events?topic=public%3Amarket", {
      signal: abort.signal,
    });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    await readSseTextUntil(reader!, () =>
      queryParams.some((params) => JSON.stringify(params) === JSON.stringify(["0", ["public:market"], 7])),
    );
    abort.abort();
    void reader!.cancel();

    expect(response.status).toBe(200);
    expect(queryParams).toContainEqual(["0", ["public:market"], 7]);
  });

  it("keeps heartbeat cadence separate from poll cadence", async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes("DELETE FROM realtime_projection_outbox")) {
          return { rows: [] };
        }

        if (sql.includes("MAX(outbox_id)")) {
          return { rows: [{ head: "0" }] };
        }

        if (sql.includes("SELECT outbox.outbox_id AS outbox_id, outbox.payload")) {
          return { rows: [] };
        }

        if (sql.includes("FROM unnest")) {
          return { rows: [{ topic: "public:market", lag: "0" }] };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db }],
      resolveActor: async () => null,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 0,
    });
    const abort = new AbortController();

    const response = await app.request("/public/events?topic=public%3Amarket", {
      signal: abort.signal,
    });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();

    const text = await readSseTextUntil(reader!, (value) => value.includes("event: sync.required"));
    abort.abort();
    void reader!.cancel();

    expect(response.status).toBe(200);
    expect(text).toContain("event: heartbeat");
  });

  it("emits an immediate heartbeat so idle SSE streams do not look completed", async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes("DELETE FROM realtime_projection_outbox")) {
          return { rows: [] };
        }

        if (sql.includes("MAX(outbox_id)")) {
          return { rows: [{ head: "0" }] };
        }

        if (sql.includes("SELECT outbox.outbox_id AS outbox_id")) {
          return { rows: [] };
        }

        if (sql.includes("FROM unnest")) {
          return { rows: [{ topic: "public:market", lag: "0" }] };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db }],
      resolveActor: async () => null,
      pollIntervalMs: 1_000,
      heartbeatIntervalMs: 60_000,
    });
    const abort = new AbortController();

    const response = await app.request("/public/events?topic=public%3Amarket", {
      signal: abort.signal,
    });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();

    const initial = await reader!.read();
    const initialText = new TextDecoder().decode(initial.value);
    expect(initialText).toContain("event: heartbeat");
    await reader!.cancel();
    abort.abort();

    expect(response.status).toBe(200);
    expect(initialText).toContain("retry: 1000");
  });

  it("ends the stream and releases its lease when the request is a HEAD", async () => {
    const limiter = createInMemoryRealtimeStreamLimiter();
    let openedCount = 0;
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db: { query: async () => ({ rows: [] }) } }],
      resolveActor: async () => null,
      pollIntervalMs: 60_000,
      streamLimiter: limiter,
      observer: {
        connectionOpened: () => {
          openedCount += 1;
        },
        wakeWaitEnded: () => undefined,
      },
    });
    const abort = new AbortController();

    try {
      const response = await app.request("/public/events?topic=public%3Amarket", {
        method: "HEAD",
        signal: abort.signal,
      });

      expect(response.status).toBe(200);
      expect(response.body).toBeNull();
      expect(openedCount).toBe(1);
      await expect.poll(() => limiter.activeConnectionCount?.()).toBe(0);
    } finally {
      abort.abort();
    }
  });

  it("requires sync instead of replaying an unbounded backlog", async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes("DELETE FROM realtime_projection_outbox")) {
          return { rows: [] };
        }

        if (sql.includes("SELECT outbox.outbox_id AS outbox_id, outbox.payload")) {
          return {
            rows: [
              {
                outbox_id: "7",
                payload: {
                  kind: "projection.patch",
                  context: "discovery",
                  projection: "discovery-market-projection",
                  topics: ["public:market"],
                  changes: [
                    {
                      op: "summary",
                      entity: "discovery.marketSummary",
                      id: "item_1",
                      value: { active_listing_count: 1 },
                    },
                  ],
                },
              },
            ],
          };
        }

        if (sql.includes("MAX(outbox_id)")) {
          return { rows: [{ head: "9" }] };
        }

        if (sql.includes("FROM unnest")) {
          return { rows: [{ topic: "public:market", lag: "2" }] };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };
    const app = createRealtimeRoutes({
      stores: [{ contextName: "discovery", db }],
      resolveActor: async () => null,
      batchSize: 1,
      maxConsecutiveFullBatches: 1,
      pollIntervalMs: 60_000,
    });
    const abort = new AbortController();

    const response = await app.request("/public/events?topic=public%3Amarket", {
      headers: {
        "Last-Event-ID": encodeRealtimeCursor({ discovery: "0" }),
      },
      signal: abort.signal,
    });
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();

    const text = await readSseTextUntil(reader!, (value) => value.includes("event: sync.required"));
    await reader!.cancel();
    abort.abort();

    expect(response.status).toBe(200);
    expect(text).toContain("event: sync.required");
    expect(text).toContain('"reason":"replay-backpressure"');
    expect(text).toContain(`id: ${encodeRealtimeCursor({ discovery: "9" })}`);
    expect(text).not.toContain("event: projection.patch");
  });

  /** One context's outbox: its patches for `public:market`, and how far it was pruned. */
  function outboxOf(contextName: string, outboxIds: readonly string[], prunedThrough = "0") {
    const head = outboxIds.at(-1) ?? prunedThrough;
    return {
      contextName,
      db: {
        query: async (sql: string, params?: readonly unknown[]) => {
          if (sql.includes("FROM realtime_projection_topic_heads")) {
            return { rows: outboxIds.length > 0 ? [{ topic: "public:market", outbox_id: head }] : [] };
          }
          if (sql.includes("MAX(outbox_id)")) return { rows: [{ head }] };
          if (sql.includes("pruned_through_outbox_id")) {
            return { rows: [{ pruned_through_outbox_id: prunedThrough }] };
          }
          if (sql.includes("SELECT outbox.outbox_id AS outbox_id")) {
            return {
              rows: outboxIds
                .filter((outboxId) => BigInt(outboxId) > BigInt(String(params?.[0])))
                .map((outboxId) => ({
                  outbox_id: outboxId,
                  payload: {
                    kind: "projection.patch",
                    context: contextName,
                    projection: `${contextName}-market`,
                    topics: ["public:market"],
                    changes: [{ op: "remove", entity: `${contextName}.listing`, id: `${contextName}_${outboxId}` }],
                  },
                })),
            };
          }
          return { rows: [] };
        },
      },
    };
  }

  /** The first `count` events after the opening heartbeat, as `[event, id, data]`. */
  async function eventsFrom(stores: ReturnType<typeof outboxOf>[], lastEventId: string, count: number) {
    const app = createRealtimeRoutes({
      stores,
      resolveActor: async () => null,
      pollIntervalMs: 60_000,
      heartbeatIntervalMs: 60_000,
    });
    const abort = new AbortController();
    const response = await app.request("/public/events?topic=public%3Amarket", {
      headers: { "Last-Event-ID": lastEventId },
      signal: abort.signal,
    });
    const reader = response.body!.getReader();
    const complete = (text: string) => text.split("\n\n").length - 1;
    const text = await readSseTextUntil(reader, (value) => complete(value) >= count + 1, 20);
    abort.abort();
    await reader.cancel();
    const field = (event: string, name: string) =>
      event
        .split("\n")
        .find((line) => line.startsWith(`${name}: `))
        ?.slice(name.length + 2) ?? "";
    return text
      .split("\n\n")
      .slice(1, count + 1)
      .map((event) => ({ event: field(event, "event"), id: field(event, "id"), data: field(event, "data") }));
  }

  it("still sends another context's patch to a page that lost its connection between the two", async () => {
    const stores = [outboxOf("catalog", ["4", "5"]), outboxOf("discovery", ["7"])];

    const all = await eventsFrom(stores, encodeRealtimeCursor({ catalog: "3", discovery: "6" }), 3);
    expect(all.map(({ id }) => decodeRealtimeCursor(id))).toEqual([
      { catalog: "4", discovery: "6" },
      { catalog: "5", discovery: "6" },
      { catalog: "5", discovery: "7" },
    ]);

    // The connection is lost after the second event: connecting again brings the third.
    const [rest] = await eventsFrom(stores, all[1]!.id, 1);
    expect(rest).toMatchObject({ event: "projection.patch", id: all[2]!.id });
    expect(rest!.data).toContain('"id":"discovery_7"');
  });

  it("names only the expired context's new position when a page has to load again", async () => {
    const stores = [outboxOf("catalog", [], "9"), outboxOf("discovery", ["7"])];

    const events = await eventsFrom(stores, encodeRealtimeCursor({ catalog: "3", discovery: "6" }), 2);

    expect(events.map(({ event, id }) => [event, decodeRealtimeCursor(id)])).toEqual([
      ["sync.required", { catalog: "9", discovery: "6" }],
      ["projection.patch", { catalog: "9", discovery: "7" }],
    ]);
    expect(events[0]!.data).toContain('"reason":"cursor-expired"');
  });
});

describe("realtime status snapshot", () => {
  it("summarizes context heads, active connection count, and public route config", async () => {
    const db = {
      query: async (sql: string) => {
        if (sql.includes("MAX(outbox_id)")) {
          return { rows: [{ head: "5" }] };
        }

        throw new Error(`Unexpected query: ${sql}`);
      },
    };

    const snapshot = await createRealtimeStatusSnapshot({
      stores: [
        { contextName: "catalog", exactTopics: ["public:market"], topicPrefixes: ["item:"], db },
        { contextName: "discovery", exactTopics: [], topicPrefixes: ["listing:"], db },
      ],
      activeConnectionCount: 3,
      wakeSignalConfigured: true,
      routeTuning: {
        batchSize: 25,
      },
      resourceLimits: {
        maxActiveStreams: 10,
      },
    });

    expect(snapshot).toMatchObject({
      activeConnectionCount: 3,
      wakeSignalConfigured: true,
      routeTuning: { batchSize: 25 },
      resourceLimits: { maxActiveStreams: 10 },
      routeConfig: {
        cursorSigningConfigured: false,
      },
      stores: [
        {
          contextName: "catalog",
          exactTopics: ["public:market"],
          topicPrefixes: ["item:"],
          head: "5",
        },
        {
          contextName: "discovery",
          exactTopics: [],
          topicPrefixes: ["listing:"],
          head: "5",
        },
      ],
    });
  });
});

describe("realtime cursors", () => {
  it("round-trips opaque cursor ids", () => {
    const cursor = { discovery: "42", marketplace: "7" };

    expect(decodeRealtimeCursor(encodeRealtimeCursor(cursor))).toEqual(cursor);
  });

  it("supports signed cursor ids and rejects tampered unsigned cursors when signing is required", () => {
    const cursor = { discovery: "42" };
    const signed = encodeRealtimeCursor(cursor, "secret");

    expect(decodeRealtimeCursor(signed, "secret")).toEqual(cursor);
    expect(decodeRealtimeCursor(encodeRealtimeCursor(cursor), "secret")).toEqual({});
    expect(decodeRealtimeCursor(signed, "other-secret")).toEqual({});
  });

  it("accepts previous cursor signing keys during key rotation", () => {
    const cursor = { discovery: "42" };
    const signedWithPreviousKey = encodeRealtimeCursor(cursor, "old-secret");

    expect(
      decodeRealtimeCursor(signedWithPreviousKey, {
        current: "new-secret",
        previous: ["old-secret"],
      }),
    ).toEqual(cursor);
    expect(
      decodeRealtimeCursor(signedWithPreviousKey, {
        current: "new-secret",
        previous: [],
      }),
    ).toEqual({});
  });

  it("ignores malformed cursors", () => {
    expect(decodeRealtimeCursor("not valid")).toEqual({});
    expect(
      decodeRealtimeCursor(
        encodeRealtimeCursor({
          discovery: "9223372036854775807",
          marketplace: "9223372036854775808",
          ordering: "9".repeat(400),
          settlement: "-1",
        }),
      ),
    ).toEqual({ discovery: "9223372036854775807" });
  });
});

describe("realtime topic parsing", () => {
  it("accepts repeated and comma-separated topic query parameters", () => {
    const params = new URLSearchParams("topic=public%3Amarket&topics=item%3Aone,item%3Atwo&topic=item%3Aone");

    expect(parseRealtimeTopics(params)).toEqual(["item:one", "item:two", "public:market"]);
  });

  it("inspects normalization changes without authorizing topics", () => {
    expect(inspectRealtimeTopicNormalization([" public:market ", "public:market", "", "item:item_1"])).toMatchObject({
      requestedCount: 4,
      normalizedCount: 2,
      duplicateCount: 1,
      blankCount: 1,
      invalidCount: 0,
    });
  });

  it("matches internal exact and prefix topic patterns", () => {
    expect(matchesRealtimeTopicPattern("item:item_1", "item:*")).toBe(true);
    expect(matchesRealtimeTopicPattern("account:account_1:offers", "account:*")).toBe(true);
    expect(matchesRealtimeTopicPattern("listing:list_1", "listing:list_1")).toBe(true);
    expect(matchesRealtimeTopicPattern("public-account:account_1", "item:*")).toBe(false);
  });
});

describe("realtime store topic ownership", () => {
  it("filters context stores to the topic families they own", () => {
    const discoveryStore = {
      contextName: "discovery",
      db: { query: async () => ({ rows: [] }) },
      exactTopics: ["public:market"],
      topicPrefixes: ["item:", "listing:", "public-account:"],
    };
    const marketplaceStore = {
      contextName: "marketplace",
      db: { query: async () => ({ rows: [] }) },
      topicPrefixes: ["account:"],
    };

    expect(
      selectRealtimeStoresForTopics([discoveryStore, marketplaceStore], ["public:market", "item:item_1"]).map(
        (store) => store.contextName,
      ),
    ).toEqual(["discovery"]);
    expect(
      selectRealtimeStoresForTopics([discoveryStore, marketplaceStore], ["account:account_1:offers"]).map(
        (store) => store.contextName,
      ),
    ).toEqual(["marketplace"]);
  });
});
