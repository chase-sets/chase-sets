import { describe, expect, it, vi } from "vitest";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type {
  AppendToStreamInput,
  GlobalPosition,
  ReadAllInput,
  ReadStreamInput,
  StoredEvent,
} from "@chase-sets/event-core/storage";
import { ZERO_GLOBAL_POSITION } from "@chase-sets/event-core/storage";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { getEventCommitMetadata, runWithEventCommitMetadata } from "@chase-sets/event-core/consistency";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { carryPgCommitOutcome, isPgCommitOutcomeUnknown, withPgTransaction } from "@chase-sets/event-core-postgres";
import { createPolicyCache } from "./cache";
import { gracePeriodPolicy } from "./examples/grace-period-policy";
import { buildPolicyDocumentProjectionHandlers } from "./projection";
import { createPolicyRuntime } from "./runtime";
import { definePolicy } from "./define-policy";

const context = {
  tenantId: "tnt_test" as never,
  audit: {
    performedByUserId: "usr_admin" as never,
    forAccountId: "acc_admin" as never,
  },
};

const syntheticConsentPolicy = definePolicy({
  policyKey: "synthetic.consent-version",
  contextName: "synthetic",
  schemaSummary: "{ version: string }",
  defaultValue: { version: "v1" },
  decodeValue(raw) {
    if (
      typeof raw !== "object" ||
      raw === null ||
      Array.isArray(raw) ||
      !("version" in raw) ||
      typeof raw.version !== "string"
    ) {
      throw new Error("Invalid synthetic version");
    }
    return { version: raw.version };
  },
});

describe("guarded consent document activation", () => {
  it("refuses an advance-only repeat without moving the authority", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    const runtime = createPolicyRuntime({ eventStore, db });
    const version = "offer-automatic-charge-v1";
    const actorUserId = "synthetic-operator";
    const { documentId } = await runtime.createPolicyDocument(
      syntheticConsentPolicy,
      {
        value: { version },
        status: "active",
        effectiveFrom: "2026-09-01T00:00:00.000Z",
        effectiveUntil: null,
        actorUserId,
      },
      context,
    );
    const params = { version, documentId, actorUserId, advanceOnly: true };
    const first = await runtime.activateConsentPolicyVersion(syntheticConsentPolicy, params, context);
    expect(first).toMatchObject({ activeVersion: version, authorityVersion: 2 });
    await expect(runtime.activateConsentPolicyVersion(syntheticConsentPolicy, params, context)).rejects.toMatchObject({
      code: "version_not_newer",
    });
    expect(await runtime.consentActivation.read(syntheticConsentPolicy.policyKey)).toEqual(first);
  });

  it("folds beyond one page without projection authority and guards an exact-repeat no-op", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db, queryLog } = createFakePolicyDb();
    const runtime = createPolicyRuntime({ eventStore, db });
    const { documentId } = await runtime.createPolicyDocument(
      syntheticConsentPolicy,
      {
        value: { version: "v1" },
        status: "active",
        effectiveFrom: "2026-09-01T00:00:00.000Z",
        effectiveUntil: null,
        actorUserId: "synthetic-operator",
      },
      context,
    );
    const streamId = `platform-policy.document-${documentId}`;
    await eventStore.appendToStream({
      streamId,
      expectedVersion: 1,
      context,
      events: Array.from({ length: 500 }, () => ({
        eventType: "platform-policy.document.revised",
        payload: {
          documentId,
          policyKey: syntheticConsentPolicy.policyKey,
          value: { version: "v2" },
          status: "active",
          effectiveFrom: "2026-09-01T00:00:00.000Z",
          effectiveUntil: null,
          actorUserId: "synthetic-operator",
        },
      })),
    });
    const queryCount = queryLog.length;
    const params = { version: "v2", documentId, actorUserId: "synthetic-operator" };
    const first = await runtime.activateConsentPolicyVersion(syntheticConsentPolicy, params, context);
    expect(first).toMatchObject({ activeVersion: "v2", authorityVersion: 2 });
    expect(await runtime.activateConsentPolicyVersion(syntheticConsentPolicy, params, context)).toEqual(first);
    expect(queryLog).toHaveLength(queryCount);
    const guardedStore: EventStore = {
      ...eventStore,
      appendToStreams: async (inputs) => {
        expect(inputs).toHaveLength(2);
        expect(inputs[0]).toMatchObject({ streamId, expectedVersion: 501, events: [] });
        expect(inputs[1]).toMatchObject({ expectedVersion: 2, events: [] });
        await eventStore.appendToStream({
          streamId,
          expectedVersion: 501,
          context,
          events: [
            {
              eventType: "platform-policy.document.revised",
              payload: {
                documentId,
                policyKey: syntheticConsentPolicy.policyKey,
                value: { version: "v3" },
                status: "active",
                effectiveFrom: "2026-09-01T00:00:00.000Z",
                effectiveUntil: null,
                actorUserId: "synthetic-operator",
              },
            },
          ],
        });
        return eventStore.appendToStreams!(inputs);
      },
    };
    await expect(
      createPolicyRuntime({ eventStore: guardedStore, db }).activateConsentPolicyVersion(
        syntheticConsentPolicy,
        params,
        context,
      ),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });
    expect((await runtime.consentActivation.read(syntheticConsentPolicy.policyKey)).authorityVersion).toBe(2);
  });

  it("fails closed on an over-bound document before registration", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    const runtime = createPolicyRuntime({ eventStore, db });
    const streamId = "platform-policy.document-synthetic-long";
    await eventStore.appendToStream({
      streamId,
      expectedVersion: "no_stream",
      context,
      events: Array.from({ length: 10_000 }, () => ({ eventType: "synthetic.unreadable", payload: {} })),
    });
    await expect(
      runtime.activateConsentPolicyVersion(
        syntheticConsentPolicy,
        {
          version: "v1",
          documentId: "synthetic-long",
          actorUserId: "synthetic-operator",
        },
        context,
      ),
    ).rejects.toMatchObject({ name: "EventStreamTooLongError", maxEvents: 9_999 });
    expect((await runtime.consentActivation.read(syntheticConsentPolicy.policyKey)).registered).toBe(false);
  });
});

/**
 * A minimal in-memory stand-in for the platform_policy_documents /
 * platform_policy_document_history tables, matched against the exact SQL
 * shapes this package's own queries.ts and projection.ts emit. It lets the
 * runtime test exercise the real command handler, the real projection
 * handlers, and the real resolver/cache together without a live Postgres.
 * A document write is skipped for a row at the same or a later stream
 * version only when the statement itself carries that comparison.
 */
function createFakePolicyDb(options: Readonly<{ overlappingDocumentId?: string }> = {}) {
  const documents = new Map<string, Record<string, unknown>>();
  const history: Record<string, unknown>[] = [];
  const queryLog: string[] = [];

  const db = {
    query: async (sql: string, params: readonly unknown[] = []) => {
      queryLog.push(sql);

      if (sql.includes("INSERT INTO platform_policy_document_history")) {
        const [
          documentId,
          policyKey,
          eventId,
          eventType,
          actorUserId,
          status,
          value,
          effectiveFrom,
          effectiveUntil,
          recordedAt,
        ] = params;
        if (history.some((row) => row.event_id === eventId)) return { rows: [] };
        history.push({
          history_id: String(history.length + 1),
          event_id: eventId,
          document_id: documentId,
          policy_key: policyKey,
          event_type: eventType,
          actor_user_id: actorUserId,
          status,
          value: JSON.parse(value as string),
          effective_from: effectiveFrom,
          effective_until: effectiveUntil,
          recorded_at: recordedAt,
        });
        return { rows: [] };
      }

      if (sql.includes("INSERT INTO platform_policy_documents")) {
        const [
          documentId,
          policyKey,
          contextName,
          schemaSummary,
          status,
          value,
          effectiveFrom,
          effectiveUntil,
          recordedAt,
          streamVersion,
        ] = params;
        const existing = documents.get(documentId as string);
        const newerOnly = sql.includes("WHERE platform_policy_documents.stream_version < EXCLUDED.stream_version");
        if (existing && newerOnly && !(Number(existing.stream_version) < Number(streamVersion))) {
          return { rows: [] };
        }
        documents.set(documentId as string, {
          document_id: documentId,
          policy_key: policyKey,
          context_name: contextName,
          schema_summary: schemaSummary,
          status,
          value: JSON.parse(value as string),
          effective_from: effectiveFrom,
          effective_until: effectiveUntil,
          created_at: existing?.created_at ?? recordedAt,
          updated_at: recordedAt,
          stream_version: streamVersion,
        });
        return { rows: [] };
      }

      if (sql.includes("UPDATE platform_policy_documents")) {
        const [documentId, status, value, effectiveFrom, effectiveUntil, recordedAt, streamVersion] = params;
        const existing = documents.get(documentId as string);
        const newerOnly = sql.includes("AND stream_version < $7");
        if (existing && (!newerOnly || Number(existing.stream_version) < Number(streamVersion))) {
          documents.set(documentId as string, {
            ...existing,
            status,
            value: JSON.parse(value as string),
            effective_from: effectiveFrom,
            effective_until: effectiveUntil,
            updated_at: recordedAt,
            stream_version: streamVersion,
          });
        }
        return { rows: [] };
      }

      if (sql.includes("tstzrange")) {
        // Overlap guard SQL is unit-tested directly in queries.test.ts; this
        // fake stays permissive unless a test names an overlapping document.
        return { rows: options.overlappingDocumentId ? [{ document_id: options.overlappingDocumentId }] : [] };
      }

      if (sql.includes("AS active_revisions")) {
        const [policyKey] = params;
        const active_revisions = String(
          history.filter((row) => row.policy_key === policyKey && row.status === "active").length,
        );
        const inactive_creates = String(
          history.filter(
            (row) => row.policy_key === policyKey && row.event_type === "created" && row.status === "inactive",
          ).length,
        );
        const activeOnly = sql.includes("AND document.status = 'active'");
        const active = [...documents.values()].filter(
          (row) => row.policy_key === policyKey && (!activeOnly || row.status === "active"),
        );
        if (options.overlappingDocumentId) {
          active.push({
            document_id: options.overlappingDocumentId,
            status: "active",
            value: {},
            effective_from: "2020-01-01T00:00:00.000Z",
            effective_until: null,
            stream_version: 1,
          });
        }
        return {
          rows: active.length
            ? active.map((row) => ({ ...row, active_revisions, inactive_creates }))
            : [{ active_revisions, inactive_creates, document_id: null }],
        };
      }

      if (sql.includes("DISTINCT ON (policy_key)")) {
        return { rows: [...documents.values()] };
      }

      if (sql.includes("FROM platform_policy_documents") && sql.includes("WHERE policy_key = $1")) {
        const [policyKey] = params;
        const rows = [...documents.values()]
          .filter((row) => row.policy_key === policyKey && row.status === "active")
          .sort((left, right) => String(right.effective_from).localeCompare(String(left.effective_from)));
        return { rows };
      }

      if (sql.includes("FROM platform_policy_documents") && sql.includes("WHERE document_id = $1")) {
        const [documentId] = params;
        const row = documents.get(documentId as string);
        return { rows: row ? [row] : [] };
      }

      if (sql.includes("FROM platform_policy_document_history")) {
        const [documentId] = params;
        return { rows: history.filter((row) => row.document_id === documentId) };
      }

      throw new Error(`fakePolicyDb: unrecognized query: ${sql}`);
    },
  };

  return { db: db as never, documents, history, queryLog };
}

describe("platform policy runtime (define -> create -> revise -> resolve -> invalidate)", () => {
  it("declares its own stream prefix on the projector (not the mounting context's default)", async () => {
    // Policy document streams are always `platform-policy.document-<id>`,
    // regardless of which bounded context mounts this runtime. The generic
    // bounded-context-runtime auto-wires any projector that doesn't declare
    // `streamPrefixes` to default to `${mountingContextName}.` -- for a
    // context whose own stream prefix isn't "platform-policy.", that default
    // would never match these streams, so the projection would silently
    // never catch up and every context-owned read model built on this
    // machinery would stay empty forever. This regression-guards the fix.
    const { eventStore } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    const runtime = createPolicyRuntime({ eventStore, db });

    expect(runtime.projectors).toHaveLength(1);
    expect(runtime.projectors[0]?.streamPrefixes).toEqual(["platform-policy.document-"]);
  });

  it("names the adopting context as the source of a document write's commit receipt", async () => {
    // The adopting context's projection subscribes under its own name, so a read
    // carrying the receipt can only wait for it when the receipt names that context.
    const receiptSources = async (runtime: ReturnType<typeof createPolicyRuntime>) =>
      runWithEventCommitMetadata(async () => {
        await runtime.createPolicyDocument(gracePeriodPolicy, createParams, context);
        return getEventCommitMetadata().sources.map((source) => source.sourceContextName);
      });
    const deps = () => ({ eventStore: createInMemoryEventStore().eventStore, db: createFakePolicyDb().db });

    expect(await receiptSources(createPolicyRuntime({ ...deps(), commitSourceContextName: "marketplace" }))).toEqual([
      "marketplace",
    ]);
    expect(await receiptSources(createPolicyRuntime(deps()))).toEqual(["platform-policy"]);
  });

  it("resolves the compiled default before any document exists", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    const runtime = createPolicyRuntime({ eventStore, db });

    const resolved = await runtime.resolvePolicy(gracePeriodPolicy, { at: "2026-01-01T00:00:00.000Z" });

    expect(resolved).toMatchObject({ source: "fallback", value: { graceDays: 3 } });
  });

  it("creates a document, resolves it, revises it, and reflects the revision without a stale cache read", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db, documents } = createFakePolicyDb();
    // A pinned age clock: this test is about the projection's invalidation, not the age bound.
    const cache = createPolicyCache({ now: () => 0 });
    const runtime = createPolicyRuntime({ eventStore, db, cache });
    // Wire the same projection handlers the runtime exposes, mirroring how a
    // host process would apply projected events after appendToStream.
    const handlers = buildPolicyDocumentProjectionHandlers(db, { onPolicyRevised: cache.invalidate });

    const { documentId } = await runtime.createPolicyDocument(
      gracePeriodPolicy,
      {
        value: { graceDays: 5 },
        status: "active",
        effectiveFrom: "2026-04-30T00:00:00.000Z",
        effectiveUntil: null,
        actorUserId: "usr_admin",
      },
      context,
    );

    // Apply the created event to the read model, as a projector would.
    expect(documents.size).toBe(0);
    const [createdStoredEvent] = await eventStore.readStream({ streamId: `platform-policy.document-${documentId}` });
    await handlers[createdStoredEvent!.eventType]?.({
      id: createdStoredEvent!.eventId,
      streamVersion: createdStoredEvent!.streamVersion,
      data: createdStoredEvent!.payload,
      timing: { recordedAt: createdStoredEvent!.recordedAt },
      audit: { performedByUserId: createdStoredEvent!.performedByUserId },
    } as never);

    const resolvedAfterCreate = await runtime.resolvePolicy(gracePeriodPolicy, { at: "2026-05-01T00:00:00.000Z" });
    expect(resolvedAfterCreate).toMatchObject({
      source: "policy",
      documentId,
      value: { graceDays: 5 },
    });

    // Resolving again must not re-read Postgres: the candidate set is cached.
    expect(cache.get(gracePeriodPolicy.policyKey)).toBeDefined();

    await runtime.revisePolicyDocument(
      gracePeriodPolicy,
      documentId,
      {
        value: { graceDays: 10 },
        status: "active",
        effectiveFrom: "2026-04-30T00:00:00.000Z",
        effectiveUntil: null,
        actorUserId: "usr_admin_2",
      },
      context,
    );

    const streamEvents = await eventStore.readStream({ streamId: `platform-policy.document-${documentId}` });
    const revisedStoredEvent = streamEvents[streamEvents.length - 1]!;
    // Inside the age bound the cache still holds the pre-revision candidate
    // until the projection actually applies the event.
    expect(cache.get(gracePeriodPolicy.policyKey)).toBeDefined();
    await handlers[revisedStoredEvent.eventType]?.({
      id: revisedStoredEvent.eventId,
      streamVersion: revisedStoredEvent.streamVersion,
      data: revisedStoredEvent.payload,
      timing: { recordedAt: revisedStoredEvent.recordedAt },
      audit: { performedByUserId: revisedStoredEvent.performedByUserId },
    } as never);

    // The projection handler invalidated the cache as part of applying the
    // revised event, so the applying process does not wait out the age bound.
    expect(cache.get(gracePeriodPolicy.policyKey)).toBeUndefined();

    const resolvedAfterRevise = await runtime.resolvePolicy(gracePeriodPolicy, { at: "2026-05-01T00:00:00.000Z" });
    expect(resolvedAfterRevise).toMatchObject({
      source: "policy",
      documentId,
      value: { graceDays: 10 },
    });
  });

  it("leaves a document at its latest revision while its stream is replayed over the kept row", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db, documents } = createFakePolicyDb();
    const runtime = createPolicyRuntime({ eventStore, db });
    const handlers = runtime.projectors[0]!.handlers;
    const { documentId } = await runtime.createPolicyDocument(gracePeriodPolicy, createParams, context);
    await runtime.revisePolicyDocument(
      gracePeriodPolicy,
      documentId,
      { ...createParams, value: { graceDays: 10 } },
      context,
    );
    await runtime.revisePolicyDocument(
      gracePeriodPolicy,
      documentId,
      { ...createParams, value: { graceDays: 20 } },
      context,
    );
    const stream = await eventStore.readStream({ streamId: `platform-policy.document-${documentId}` });
    for (const stored of stream) {
      await handlers[stored.eventType]?.(toTransportEvent(stored));
    }
    const latest = { ...documents.get(documentId) };
    expect(latest).toMatchObject({ value: { graceDays: 20 }, stream_version: 3 });

    for (const stored of stream) {
      await handlers[stored.eventType]?.(toTransportEvent(stored));
      expect(documents.get(documentId)).toEqual(latest);
    }
  });

  it("rejects a value that fails the policy's own decodeValue before any event is appended", async () => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    const runtime = createPolicyRuntime({ eventStore, db });

    await expect(
      runtime.createPolicyDocument(
        gracePeriodPolicy,
        {
          value: { graceDays: 999 } as never,
          status: "active",
          effectiveFrom: "2026-04-30T00:00:00.000Z",
          effectiveUntil: null,
          actorUserId: "usr_admin",
        },
        context,
      ),
    ).rejects.toThrow("graceDays must be an integer between 0 and 90.");
    expect(allEvents).toHaveLength(0);
  });
});

const activeWindow = {
  status: "active",
  effectiveFrom: "2026-04-30T00:00:00.000Z",
  effectiveUntil: null,
} as const;

const createParams = { value: { graceDays: 5 }, ...activeWindow, actorUserId: "usr_admin" };

/** Stores every append and loses its answer, as when the connection ends at COMMIT. The store calls that a conflict. */
function losingAnswers(eventStore: EventStore) {
  const appendToStreams = vi.fn<NonNullable<EventStore["appendToStreams"]>>(async (inputs) => {
    await eventStore.appendToStreams!(inputs);
    const lost = await withPgTransaction(
      {
        connect: async () => ({
          query: async (sql: string) => {
            if (sql === "COMMIT") throw new Error("Connection terminated unexpectedly");
            return { rows: [] };
          },
          release: () => {},
        }),
      },
      async () => null,
    ).catch((error: unknown) => error);
    throw carryPgCommitOutcome(lost, createEventStoreError("concurrency_conflict", "Retryable Postgres conflict."));
  });
  return { eventStore: { ...eventStore, appendToStreams } satisfies EventStore as EventStore, appendToStreams };
}

describe("a policy change whose COMMIT got no answer", () => {
  it.each(["inactive", "active"] as const)("is sent once and stays unknown for a new %s document", async (status) => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const losing = losingAnswers(eventStore);
    const runtime = createPolicyRuntime({ eventStore: losing.eventStore, db: createFakePolicyDb().db });

    await expect(
      runtime.createPolicyDocument(gracePeriodPolicy, { ...createParams, status }, context),
    ).rejects.toSatisfy(isPgCommitOutcomeUnknown);

    expect(losing.appendToStreams).toHaveBeenCalledTimes(1);
    expect(allEvents).toHaveLength(1);
  });

  it("stays unknown for a revision in force", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    const { documentId } = await createPolicyRuntime({ eventStore, db }).createPolicyDocument(
      gracePeriodPolicy,
      createParams,
      context,
    );
    await projectAll(eventStore, db);
    const runtime = createPolicyRuntime({ eventStore: losingAnswers(eventStore).eventStore, db });

    await expect(
      runtime.revisePolicyDocument(
        gracePeriodPolicy,
        documentId,
        { ...createParams, value: { graceDays: 6 } },
        context,
      ),
    ).rejects.toSatisfy(isPgCommitOutcomeUnknown);
  });

  it("is settled by the stored events for a policy's first document", async () => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const runtime = createPolicyRuntime({
      eventStore: losingAnswers(eventStore).eventStore,
      db: createFakePolicyDb().db,
    });
    const { status: _status, ...first } = createParams;

    await expect(runtime.createFirstPolicyDocument(gracePeriodPolicy, first, context)).resolves.toBeUndefined();
    expect(allEvents).toHaveLength(1);
  });
});

function revisedEvent(documentId: string, graceDays: number) {
  return {
    eventType: "platform-policy.document.revised",
    payload: {
      documentId,
      policyKey: gracePeriodPolicy.policyKey,
      value: { graceDays },
      ...activeWindow,
      actorUserId: "usr_admin",
    },
  };
}

/** Records every append's identity and expected version, a stream that is only checked included, then forwards it. */
function recordAppends(eventStore: EventStore) {
  const appends: { streamId: string; expectedVersion: unknown; eventCount: number }[] = [];
  const record = (input: AppendToStreamInput) =>
    appends.push({
      streamId: input.streamId,
      expectedVersion: input.expectedVersion,
      eventCount: input.events.length,
    });
  const recorded: EventStore = {
    ...eventStore,
    appendToStream: async (input) => {
      record(input);
      return eventStore.appendToStream(input);
    },
    appendToStreams: async (inputs) => {
      inputs.forEach(record);
      return eventStore.appendToStreams!(inputs);
    },
  };
  return { eventStore: recorded, appends };
}

/** Creates `documentId`, then appends `revisions` revised events carrying `graceDays: 7`. */
async function seedDocumentStream(eventStore: EventStore, documentId: string, revisions: number) {
  await createPolicyRuntime({ eventStore, db: createFakePolicyDb().db }).createPolicyDocumentWithId(
    gracePeriodPolicy,
    documentId,
    createParams,
    context,
  );
  if (revisions === 0) {
    return;
  }
  await eventStore.appendToStream({
    streamId: `platform-policy.document-${documentId}`,
    expectedVersion: 1,
    context,
    events: Array.from({ length: revisions }, () => revisedEvent(documentId, 7)),
  });
}

/** Brings the read model up to the event store. */
async function projectAll(eventStore: EventStore, db: ReturnType<typeof createFakePolicyDb>["db"]) {
  const handlers = buildPolicyDocumentProjectionHandlers(db);
  for (const event of await eventStore.readAll({ limit: 500 }))
    await handlers[event.eventType]?.(toTransportEvent(event));
}

/**
 * Two runtimes over one event store and one read model, as two processes
 * are: `worker` applies the policy projection, `api` never does. One wall
 * clock drives both the age of each cache and the instant a resolution
 * without `at` asks about.
 */
function createWorkerAndApi(startAt: string) {
  const { eventStore } = createInMemoryEventStore();
  const { db, queryLog } = createFakePolicyDb();
  let wallMs = Date.parse(startAt);
  const now = () => new Date(wallMs);
  const apiCache = createPolicyCache({ now: () => wallMs });
  const apiInvalidate = vi.fn(apiCache.invalidate);
  const apiInvalidateAll = vi.fn(apiCache.invalidateAll);
  const worker = createPolicyRuntime({ eventStore, db, cache: createPolicyCache({ now: () => wallMs }), now });
  const api = createPolicyRuntime({
    eventStore,
    db,
    cache: { ...apiCache, invalidate: apiInvalidate, invalidateAll: apiInvalidateAll },
    now,
  });

  return {
    worker,
    api,
    apiInvalidate,
    apiInvalidateAll,
    activeDocumentReads: () => queryLog.filter((sql) => sql.includes("WHERE policy_key = $1")).length,
    moveTo: (at: string) => {
      wallMs = Date.parse(at);
    },
    advance: (ms: number) => {
      wallMs += ms;
    },
    /** Applies a document's latest event through the worker's own projector, as its host would. */
    projectThroughWorker: async (documentId: string) => {
      const stored = (await eventStore.readStream({ streamId: `platform-policy.document-${documentId}` })).at(-1)!;
      await worker.projectors[0]!.handlers[stored.eventType]?.({
        id: stored.eventId,
        streamVersion: stored.streamVersion,
        data: stored.payload,
        timing: { recordedAt: stored.recordedAt },
        audit: { performedByUserId: stored.performedByUserId },
      } as never);
    },
  };
}

describe("a revision reaching a process that does not apply the projection", () => {
  it("serves the old value until one second after that process's read began, then the revision", async () => {
    const processes = createWorkerAndApi("2026-05-01T00:00:00.000Z");
    const { worker, api } = processes;
    const { documentId } = await worker.createPolicyDocument(gracePeriodPolicy, createParams, context);
    await processes.projectThroughWorker(documentId);

    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({ source: "policy", value: { graceDays: 5 } });

    processes.advance(200);
    await worker.revisePolicyDocument(
      gracePeriodPolicy,
      documentId,
      { ...createParams, value: { graceDays: 10 } },
      context,
    );
    await processes.projectThroughWorker(documentId);

    expect(await worker.resolvePolicy(gracePeriodPolicy)).toMatchObject({ value: { graceDays: 10 } });
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({ value: { graceDays: 5 } });

    processes.advance(799);
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({ value: { graceDays: 5 } });

    processes.advance(1);
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({
      source: "policy",
      documentId,
      value: { graceDays: 10 },
    });
    expect(processes.apiInvalidate).not.toHaveBeenCalled();
    expect(processes.apiInvalidateAll).not.toHaveBeenCalled();
  });

  it("serves the first document to a process that cached the compiled default", async () => {
    const processes = createWorkerAndApi("2026-05-01T00:00:00.000Z");
    const { worker, api } = processes;

    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({ source: "fallback", value: { graceDays: 3 } });

    const { documentId } = await worker.createPolicyDocument(gracePeriodPolicy, createParams, context);
    await processes.projectThroughWorker(documentId);

    processes.advance(999);
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({ source: "fallback" });

    processes.advance(1);
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({ source: "policy", value: { graceDays: 5 } });
    expect(processes.apiInvalidate).not.toHaveBeenCalled();
  });

  const scheduledFrom = "2026-06-01T00:00:00.000Z";

  /** Ends the current document at `scheduledFrom` and creates its successor from that instant. */
  async function scheduleRevision(processes: ReturnType<typeof createWorkerAndApi>, currentDocumentId: string) {
    await processes.worker.revisePolicyDocument(
      gracePeriodPolicy,
      currentDocumentId,
      { ...createParams, effectiveUntil: scheduledFrom },
      context,
    );
    await processes.projectThroughWorker(currentDocumentId);
    const scheduled = await processes.worker.createPolicyDocument(
      gracePeriodPolicy,
      { ...createParams, value: { graceDays: 9 }, effectiveFrom: scheduledFrom },
      context,
    );
    await processes.projectThroughWorker(scheduled.documentId);
    return scheduled.documentId;
  }

  it("switches to a scheduled revision at effectiveFrom when its cache predates the schedule", async () => {
    const processes = createWorkerAndApi("2026-05-31T23:00:00.000Z");
    const { worker, api } = processes;
    const current = await worker.createPolicyDocument(gracePeriodPolicy, createParams, context);
    await processes.projectThroughWorker(current.documentId);

    // The latest read the process can hold that still predates the schedule:
    // it began one millisecond before the projection applied.
    processes.moveTo("2026-05-31T23:59:58.999Z");
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({ value: { graceDays: 5 } });

    processes.moveTo("2026-05-31T23:59:59.000Z");
    const scheduledDocumentId = await scheduleRevision(processes, current.documentId);

    processes.moveTo("2026-05-31T23:59:59.998Z");
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({
      documentId: current.documentId,
      value: { graceDays: 5 },
    });

    processes.moveTo(scheduledFrom);
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({
      documentId: scheduledDocumentId,
      value: { graceDays: 9 },
      effectiveFrom: scheduledFrom,
    });
    expect(processes.apiInvalidate).not.toHaveBeenCalled();
  });

  it("switches at effectiveFrom from one cached set that holds both documents", async () => {
    const processes = createWorkerAndApi("2026-05-31T23:00:00.000Z");
    const { worker, api } = processes;
    const current = await worker.createPolicyDocument(gracePeriodPolicy, createParams, context);
    await processes.projectThroughWorker(current.documentId);
    await api.resolvePolicy(gracePeriodPolicy);
    const scheduledDocumentId = await scheduleRevision(processes, current.documentId);

    processes.moveTo("2026-05-31T23:59:59.500Z");
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({ value: { graceDays: 5 } });
    const readsBeforeTheBoundary = processes.activeDocumentReads();

    processes.moveTo("2026-05-31T23:59:59.999Z");
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({
      documentId: current.documentId,
      value: { graceDays: 5 },
    });

    processes.moveTo(scheduledFrom);
    expect(await api.resolvePolicy(gracePeriodPolicy)).toMatchObject({
      documentId: scheduledDocumentId,
      value: { graceDays: 9 },
    });
    expect(processes.activeDocumentReads()).toBe(readsBeforeTheBoundary);
  });
});

describe("authoritative policy document state read", () => {
  it("returns exactly state and version from a complete replay whose decisive event is 501", async () => {
    const { eventStore } = createInMemoryEventStore();
    const documentId = "pol_replay_tail";
    const streamId = `platform-policy.document-${documentId}`;
    await seedDocumentStream(eventStore, documentId, 499);
    await eventStore.appendToStream({
      streamId,
      expectedVersion: 500,
      context,
      events: [revisedEvent(documentId, 42)],
    });
    const pageReads: number[] = [];
    const pagedStore: EventStore = {
      ...eventStore,
      readStream: async (input) => {
        pageReads.push(input.fromVersion ?? 1);
        return eventStore.readStream(input);
      },
    };
    const { db, queryLog } = createFakePolicyDb();

    const read = await createPolicyRuntime({ eventStore: pagedStore, db }).readPolicyDocumentState(documentId);

    expect(Object.keys(read).sort()).toEqual(["state", "version"]);
    expect(read).toEqual({
      state: { documentId, policyKey: gracePeriodPolicy.policyKey, value: { graceDays: 42 }, ...activeWindow },
      version: 501,
    });
    expect(pageReads).toEqual([1, 501]);
    expect(queryLog).toHaveLength(0);

    // Negative control: one page stops at event 500 and misses the decisive tail.
    const firstPage = await eventStore.readStream({ streamId });
    expect(firstPage).toHaveLength(500);
    expect(firstPage.at(-1)).toMatchObject({ streamVersion: 500, payload: { value: { graceDays: 7 } } });
  });

  it("reads an absent document as the initial state at version 0", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();

    await expect(createPolicyRuntime({ eventStore, db }).readPolicyDocumentState("pol_absent")).resolves.toEqual({
      state: {
        documentId: null,
        policyKey: null,
        status: null,
        value: null,
        effectiveFrom: null,
        effectiveUntil: null,
      },
      version: 0,
    });
  });

  it("propagates a failed continuation read and an unreplayable tail instead of returning a prefix", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    const documentId = "pol_replay_failure";
    await seedDocumentStream(eventStore, documentId, 499);
    const failingStore: EventStore = {
      ...eventStore,
      readStream: async (input) => {
        if ((input.fromVersion ?? 1) > 1) {
          throw new Error("synthetic continuation read failure");
        }
        return eventStore.readStream(input);
      },
    };
    await expect(
      createPolicyRuntime({ eventStore: failingStore, db }).readPolicyDocumentState(documentId),
    ).rejects.toThrow("synthetic continuation read failure");

    await eventStore.appendToStream({
      streamId: `platform-policy.document-${documentId}`,
      expectedVersion: 500,
      context,
      events: [{ eventType: "platform-policy.document.unknown", payload: {} }],
    });
    await expect(createPolicyRuntime({ eventStore, db }).readPolicyDocumentState(documentId)).rejects.toThrow(
      "Unhandled variant",
    );
  });
});

describe("caller-chosen policy document creation", () => {
  it("appends one create on the private stream with no_stream and no projection read", async () => {
    const { eventStore: store } = createInMemoryEventStore();
    const { eventStore, appends } = recordAppends(store);
    // A projected overlap would reject the random-id create; this seam must not consult it.
    const { db, queryLog } = createFakePolicyDb({ overlappingDocumentId: "pol_projected_overlap" });
    const runtime = createPolicyRuntime({ eventStore, db });

    await expect(
      runtime.createPolicyDocumentWithId(gracePeriodPolicy, "pol_chosen", createParams, context),
    ).resolves.toEqual({ documentId: "pol_chosen", version: 1 });
    await expect(
      runtime.createPolicyDocumentWithId(gracePeriodPolicy, "pol_chosen", createParams, context),
    ).rejects.toThrow("Policy document has already been created.");

    expect(appends).toEqual([
      { streamId: "platform-policy.document-pol_chosen", expectedVersion: "no_stream", eventCount: 1 },
    ]);
    expect(await store.readStream({ streamId: "platform-policy.document-pol_chosen" })).toMatchObject([
      { streamVersion: 1, eventType: "platform-policy.document.created", payload: { documentId: "pol_chosen" } },
    ]);
    expect(queryLog).toHaveLength(0);
  });

  it("rejects a create that loses the race to a concurrent create of the same id", async () => {
    const { eventStore } = createInMemoryEventStore();
    const { db, documents } = createFakePolicyDb();
    const streamId = "platform-policy.document-pol_raced";
    const racingStore: EventStore = {
      ...eventStore,
      appendToStream: async (input) => {
        // The competing create commits after this command loaded an empty stream.
        await eventStore.appendToStream({ streamId, expectedVersion: "no_stream", context, events: input.events });
        return eventStore.appendToStream(input);
      },
    };

    await expect(
      createPolicyRuntime({ eventStore: racingStore, db }).createPolicyDocumentWithId(
        gracePeriodPolicy,
        "pol_raced",
        createParams,
        context,
      ),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });
    expect(await eventStore.readStream({ streamId })).toHaveLength(1);
    expect(documents.size).toBe(0);
  });

  it("rejects an id whose recorded form would differ from its stream identity", async () => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();

    await expect(
      createPolicyRuntime({ eventStore, db }).createPolicyDocumentWithId(
        gracePeriodPolicy,
        " pol_padded",
        createParams,
        context,
      ),
    ).rejects.toThrow("Policy document id must not have surrounding whitespace.");
    expect(allEvents).toHaveLength(0);
  });

  it("refuses a create that overlaps the policy in force, and appends nothing", async () => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const { db } = createFakePolicyDb({ overlappingDocumentId: "pol_existing" });

    await expect(
      createPolicyRuntime({ eventStore, db }).createPolicyDocument(gracePeriodPolicy, createParams, context),
    ).rejects.toThrow(
      `Active policy document pol_existing already covers policy '${gracePeriodPolicy.policyKey}' for that effective window.`,
    );
    expect(allEvents).toHaveLength(0);
  });
});

describe("the first policy document", () => {
  const firstParams = {
    value: { graceDays: 1 },
    effectiveFrom: "2026-01-01T00:00:00.000Z",
    effectiveUntil: null,
    actorUserId: "usr_bootstrap",
  };
  const storeAnotherPolicy = (eventStore: EventStore, documentId: string) =>
    createPolicyRuntime({ eventStore, db: createFakePolicyDb().db }).createPolicyDocumentWithId(
      syntheticConsentPolicy,
      documentId,
      { ...createParams, value: { version: "v1" } },
      context,
    );
  const stored = (events: readonly StoredEvent[]) =>
    events.map(({ eventType, payload }) => [eventType.split(".").at(-1), payload]);

  it("goes in force when the policy never had one, and only once", async () => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const { db, queryLog } = createFakePolicyDb();
    await storeAnotherPolicy(eventStore, "pol_another_policy");
    const runtime = createPolicyRuntime({ eventStore, db });

    await runtime.createFirstPolicyDocument(gracePeriodPolicy, firstParams, context);
    await runtime.createFirstPolicyDocument(gracePeriodPolicy, firstParams, context);

    expect(stored(allEvents.slice(1))).toEqual([
      [
        "created",
        expect.objectContaining({ policyKey: gracePeriodPolicy.policyKey, ...firstParams, status: "active" }),
      ],
    ]);
    expect(queryLog).toHaveLength(0);
  });

  it.each(["active", "inactive"] as const)(
    "is left out when the events hold an %s one that the read model does not show",
    async (status) => {
      const { eventStore, allEvents } = createInMemoryEventStore();
      const runtime = createPolicyRuntime({ eventStore, db: createFakePolicyDb().db });
      // Stored under a random id, as an earlier release did, behind a page of other policies.
      for (let other = 0; other < 500; other += 1) {
        await storeAnotherPolicy(eventStore, `pol_other_${other}`);
      }
      await runtime.createPolicyDocumentWithId(gracePeriodPolicy, "pol_random", { ...createParams, status }, context);

      await runtime.createFirstPolicyDocument(gracePeriodPolicy, firstParams, context);

      expect(allEvents).toHaveLength(501);
    },
  );

  it.each([
    ["active", false],
    ["active", true],
    ["inactive", false],
    ["inactive", true],
  ] as const)("gives way to an %s one stored after the events were read (shown: %s)", async (status, shown) => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    let raced = false;
    const racingStore: EventStore = {
      ...eventStore,
      readAll: async (input) => {
        const events = await eventStore.readAll(input);
        if (raced) return events;
        raced = true;
        await createPolicyRuntime({ eventStore, db }).createPolicyDocument(
          gracePeriodPolicy,
          { ...createParams, status },
          context,
        );
        if (shown) await projectAll(eventStore, db);
        return events;
      },
    };

    await createPolicyRuntime({ eventStore: racingStore, db }).createFirstPolicyDocument(
      gracePeriodPolicy,
      firstParams,
      context,
    );

    expect(stored(allEvents)).toEqual([["created", expect.objectContaining({ status, value: { graceDays: 5 } })]]);
  });

  it("reports a conflict that left the policy without a document", async () => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    // What the store answers for a lock timeout or a cancelled statement too.
    const conflict = Object.assign(new Error("lock timeout"), { code: "concurrency_conflict" });
    const refusingStore: EventStore = { ...eventStore, appendToStreams: () => Promise.reject(conflict) };

    await expect(
      createPolicyRuntime({ eventStore: refusingStore, db: createFakePolicyDb().db }).createFirstPolicyDocument(
        gracePeriodPolicy,
        firstParams,
        context,
      ),
    ).rejects.toBe(conflict);
    expect(allEvents).toHaveLength(0);
  });
});

describe("conditional policy document revision", () => {
  const reviseParams = { value: { graceDays: 9 }, ...activeWindow, actorUserId: "usr_admin" };

  it("forwards the expected version to the append boundary", async () => {
    const { eventStore: store } = createInMemoryEventStore();
    await seedDocumentStream(store, "pol_revised", 0);
    const { eventStore, appends } = recordAppends(store);
    const { db } = createFakePolicyDb();
    await projectAll(store, db);
    const runtime = createPolicyRuntime({ eventStore, db });

    await expect(
      runtime.revisePolicyDocument(gracePeriodPolicy, "pol_revised", reviseParams, context, { expectedVersion: 1 }),
    ).resolves.toEqual({ documentId: "pol_revised", version: 2 });
    expect(appends).toHaveLength(3);
    expect(appends).toContainEqual({
      streamId: "platform-policy.document-pol_revised",
      expectedVersion: 1,
      eventCount: 1,
    });
    expect(appends).toContainEqual({ streamId: expect.any(String), expectedVersion: "no_stream", eventCount: 0 });
  });

  it("appends nothing when the stream moved past the version the caller read", async () => {
    const { eventStore } = createInMemoryEventStore();
    await seedDocumentStream(eventStore, "pol_revised", 0);
    const { db } = createFakePolicyDb();
    await projectAll(eventStore, db);
    const runtime = createPolicyRuntime({ eventStore, db });
    const { version: readVersion } = await runtime.readPolicyDocumentState("pol_revised");
    await runtime.revisePolicyDocument(
      gracePeriodPolicy,
      "pol_revised",
      { ...reviseParams, value: { graceDays: 8 }, actorUserId: "usr_other" },
      context,
    );

    await expect(
      runtime.revisePolicyDocument(gracePeriodPolicy, "pol_revised", reviseParams, context, {
        expectedVersion: readVersion,
      }),
    ).rejects.toMatchObject({ code: "concurrency_conflict" });
    expect(await runtime.readPolicyDocumentState("pol_revised")).toMatchObject({
      version: 2,
      state: { value: { graceDays: 8 } },
    });
  });

  it("keeps four-argument revisions on the loaded version and the overlap rejection", async () => {
    const { eventStore: store } = createInMemoryEventStore();
    await seedDocumentStream(store, "pol_revised", 0);
    const { eventStore, appends } = recordAppends(store);
    const { db } = createFakePolicyDb();
    await projectAll(store, db);
    const covered = createFakePolicyDb({ overlappingDocumentId: "pol_other" });
    await projectAll(store, covered.db);

    await createPolicyRuntime({ eventStore, db }).revisePolicyDocument(
      gracePeriodPolicy,
      "pol_revised",
      reviseParams,
      context,
    );
    await expect(
      createPolicyRuntime({ eventStore, db: covered.db }).revisePolicyDocument(
        gracePeriodPolicy,
        "pol_revised",
        reviseParams,
        context,
      ),
    ).rejects.toThrow("Active policy document pol_other already covers");
    expect(appends.filter((append) => append.eventCount > 0)).toEqual([
      { streamId: "platform-policy.document-pol_revised", expectedVersion: 1, eventCount: 1 },
    ]);
  });
});

describe("putting a policy in force while another change is stored", () => {
  const changed = "This policy was changed a moment ago. Look at it again, then repeat your change.";
  const inForce = { value: { graceDays: 9 }, ...activeWindow, actorUserId: "usr_admin" };

  /** Two documents out of force, both shown, and a runtime whose read model stays where it is. */
  async function twoOutOfForce() {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    const runtime = createPolicyRuntime({ eventStore, db });
    const ids: string[] = [];
    for (let index = 0; index < 2; index += 1)
      ids.push(
        (await runtime.createPolicyDocument(gracePeriodPolicy, { ...createParams, status: "inactive" }, context))
          .documentId,
      );
    await projectAll(eventStore, db);
    return { allEvents, db, eventStore, runtime, first: ids[0]!, second: ids[1]! };
  }

  it("refuses a revision after a create it could not see, and the other way round", async () => {
    const one = await twoOutOfForce();
    await one.runtime.createPolicyDocument(gracePeriodPolicy, createParams, context);
    await expect(one.runtime.revisePolicyDocument(gracePeriodPolicy, one.first, inForce, context)).rejects.toThrow(
      changed,
    );
    expect(one.allEvents).toHaveLength(3);

    const other = await twoOutOfForce();
    await other.runtime.revisePolicyDocument(gracePeriodPolicy, other.first, inForce, context);
    await expect(other.runtime.createPolicyDocument(gracePeriodPolicy, createParams, context)).rejects.toThrow(changed);
    expect(other.allEvents).toHaveLength(3);
  });

  it("refuses the second of two revisions that could not see each other", async () => {
    const { allEvents, db, eventStore, first, runtime, second } = await twoOutOfForce();
    await runtime.revisePolicyDocument(gracePeriodPolicy, first, inForce, context);
    await expect(runtime.revisePolicyDocument(gracePeriodPolicy, second, inForce, context)).rejects.toThrow(changed);
    expect(allEvents).toHaveLength(3);

    await projectAll(eventStore, db);
    await expect(runtime.revisePolicyDocument(gracePeriodPolicy, second, inForce, context)).rejects.toThrow(
      `Active policy document ${first} already covers`,
    );
  });

  /** A runtime that reads the policy as it is shown now, whatever is shown later. */
  async function readingAsOfNow(eventStore: EventStore) {
    const { db } = createFakePolicyDb();
    await projectAll(eventStore, db);
    return createPolicyRuntime({ eventStore, db });
  }

  it.each(["a create", "a revision"])(
    "refuses %s that read the policy before another document was stored, shown and put in force",
    async (late) => {
      const { allEvents, db, eventStore, first, runtime } = await twoOutOfForce();
      const slow = await readingAsOfNow(eventStore);

      const outOfForce = { ...createParams, status: "inactive" as const };
      const { documentId } = await runtime.createPolicyDocument(gracePeriodPolicy, outOfForce, context);
      await projectAll(eventStore, db);
      await runtime.revisePolicyDocument(gracePeriodPolicy, documentId, inForce, context);
      await projectAll(eventStore, db);

      await expect(
        late === "a create"
          ? slow.createPolicyDocument(gracePeriodPolicy, createParams, context)
          : slow.revisePolicyDocument(gracePeriodPolicy, first, inForce, context),
      ).rejects.toThrow(changed);
      expect(allEvents).toHaveLength(4);
    },
  );

  it.each(["active", "inactive"] as const)(
    "refuses to widen a document created %s when a later one, stored since the policy was read, starts at its end",
    async (status) => {
      const { eventStore, allEvents } = createInMemoryEventStore();
      const { db } = createFakePolicyDb();
      const runtime = createPolicyRuntime({ eventStore, db });
      const slow = await readingAsOfNow(eventStore);
      const january = { effectiveFrom: "2027-01-01T00:00:00.000Z", effectiveUntil: "2027-02-01T00:00:00.000Z" };
      const february = { effectiveFrom: "2027-02-01T00:00:00.000Z", effectiveUntil: null };

      const start = { ...createParams, ...january, status };
      const { documentId } = await runtime.createPolicyDocument(gracePeriodPolicy, start, context);
      await projectAll(eventStore, db);
      await runtime.revisePolicyDocument(gracePeriodPolicy, documentId, { ...inForce, ...january }, context);
      await projectAll(eventStore, db);
      await runtime.createPolicyDocument(gracePeriodPolicy, { ...createParams, ...february }, context);

      const wider = { ...inForce, ...january, effectiveUntil: null };
      await expect(slow.revisePolicyDocument(gracePeriodPolicy, documentId, wider, context)).rejects.toThrow(changed);
      expect(allEvents).toHaveLength(3);
    },
  );

  it("stores documents out of force one after another before any is shown", async () => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const { db } = createFakePolicyDb();
    const runtime = createPolicyRuntime({ eventStore, db });
    const outOfForce = { ...createParams, status: "inactive" as const };
    // An earlier release stored it under a random id. It counts all the same.
    await runtime.createPolicyDocumentWithId(gracePeriodPolicy, "pol_earlier", outOfForce, context);
    await projectAll(eventStore, db);

    const ids = new Set<string>();
    for (let index = 0; index < 3; index += 1)
      ids.add((await runtime.createPolicyDocument(gracePeriodPolicy, outOfForce, context)).documentId);
    expect(ids.size).toBe(3);

    await projectAll(eventStore, db);
    await runtime.createPolicyDocument(gracePeriodPolicy, outOfForce, context);
    await projectAll(eventStore, db);
    await runtime.createPolicyDocument(gracePeriodPolicy, createParams, context);
    expect(allEvents).toHaveLength(6);
  });

  it("changes a policy in force again, and takes one out of force, before the read model has moved", async () => {
    const { first, runtime, second } = await twoOutOfForce();
    await runtime.revisePolicyDocument(gracePeriodPolicy, first, inForce, context);
    await expect(runtime.revisePolicyDocument(gracePeriodPolicy, first, inForce, context)).resolves.toEqual({
      documentId: first,
      version: 3,
    });
    await runtime.revisePolicyDocument(gracePeriodPolicy, second, { ...inForce, status: "inactive" }, context);
    await runtime.revisePolicyDocument(gracePeriodPolicy, first, { ...inForce, status: "inactive" }, context);
  });

  it("does not put a document in force that the read model does not show yet", async () => {
    const { eventStore, allEvents } = createInMemoryEventStore();
    const runtime = createPolicyRuntime({ eventStore, db: createFakePolicyDb().db });
    const outOfForce = { ...createParams, status: "inactive" as const };
    await runtime.createPolicyDocumentWithId(gracePeriodPolicy, "pol_unseen", outOfForce, context);

    await expect(runtime.revisePolicyDocument(gracePeriodPolicy, "pol_unseen", inForce, context)).rejects.toThrow(
      changed,
    );
    await expect(runtime.revisePolicyDocument(gracePeriodPolicy, "pol_missing", inForce, context)).rejects.toThrow(
      "must be created before it can be revised",
    );
    expect(allEvents).toHaveLength(1);
  });
});
