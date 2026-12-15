import { describe, expect, it, vi } from "vitest";
import { createIdentityMutationPersistence, eligibilityScopeKeys, lockEligibilityScopes } from "./fences";
import type { PgQueryable, PgTransactionalPool, PostgresEventStore } from "@chase-sets/event-core-postgres";
import { createInMemoryEventStore } from "@chase-sets/event-core/test-support";
import { parseTypedId } from "@chase-sets/primitives/typed-ids";
import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { createPostgresConfigurationEpochStore, createPostgresEventStore } from "@chase-sets/event-core-postgres";
import { createIdentityOwnerEpochs, IdentityClosureRequired } from "../../accounts/api/owner-epochs";

it.each([false, true])("confines the horizon timeout to its own transaction (read failure: %s)", async (fail) => {
  const sql: string[] = [];
  const horizon = {
    async query<Row>(statement: string) {
      sql.push(statement);
      if (!statement.includes("WITH append_fence")) return { rows: [] };
      if (fail) throw new Error("horizon failed");
      return { rows: [{ head: "1" } as Row] };
    },
    release: vi.fn(),
  };
  const command = { query: vi.fn(async () => ({ rows: [] })), release: vi.fn() };
  const pool: PgTransactionalPool = {
    query: command.query,
    connect: vi.fn<PgTransactionalPool["connect"]>().mockResolvedValueOnce(command).mockResolvedValueOnce(horizon),
  };
  const persistence = createIdentityMutationPersistence(pool, createPostgresEventStore({ pool }), () => []);
  // Missing projectors refuse the command after a successful horizon read.
  await expect(
    persistence.transaction([], (tx) => tx.projectionPredicate("identity-membership-projection", ["acc_synthetic"])),
  ).rejects.toThrow(fail ? "horizon failed" : "INDETERMINATE");
  expect(sql).toEqual([
    "BEGIN",
    "SET LOCAL statement_timeout = '2s'",
    expect.stringContaining("WITH append_fence"),
    fail ? "ROLLBACK" : "COMMIT",
  ]);
  expect(horizon.release).toHaveBeenCalledTimes(1);
  expect(command.release).toHaveBeenCalledTimes(1);
});

it("rolls back and releases when persisting the writer's CLOSING intent fails", async () => {
  const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [] });
  const release = vi.fn();
  const pool = { query, connect: async () => ({ query, release }) };
  const epochs = createIdentityOwnerEpochs(pool);
  const source = createPostgresConfigurationEpochStore({ pool, sourceIncarnation: "synthetic", consumers: [] });
  vi.spyOn(epochs, "source").mockResolvedValue(source);
  vi.spyOn(epochs, "enroll").mockRejectedValue(new IdentityClosureRequired(["user/usr_synthetic"]));
  vi.spyOn(source, "beginClosureInTransaction").mockRejectedValue(new Error("synthetic CLOSING persistence failure"));
  const { eventStore } = createInMemoryEventStore();
  const append = vi.fn();
  const store: PostgresEventStore = {
    ...eventStore,
    readStreamInTransaction: vi.fn(),
    appendToStreamInTransaction: vi.fn(),
    appendToStreamsInTransaction: append,
  };
  const persistence = createIdentityMutationPersistence(pool, store, () => [], epochs);
  await expect(persistence.transaction([], (tx) => tx.append!([]))).rejects.toThrow(
    "synthetic CLOSING persistence failure",
  );
  expect(query.mock.calls.map(([sql]) => sql).slice(-2)).toEqual([
    "ROLLBACK TO SAVEPOINT identity_owner_work",
    "ROLLBACK",
  ]);
  expect(release).toHaveBeenCalledOnce();
  expect(append).not.toHaveBeenCalled();
});

describe("issue-7168-ac11-caller-compatibility", () => {
  it("preserves a preference receipt batch, metadata and the original concurrency conflict", async () => {
    const { eventStore } = createInMemoryEventStore();
    const unexpected = vi.fn(async () => {
      throw new Error("unexpected eligibility work");
    });
    const conflict = createEventStoreError("concurrency_conflict", "synthetic preference race");
    const append = vi.fn<NonNullable<PostgresEventStore["appendToStreams"]>>().mockRejectedValue(conflict);
    const store: PostgresEventStore = {
      ...eventStore,
      readStream: unexpected,
      appendToStreams: append,
      readStreamInTransaction: unexpected,
      appendToStreamInTransaction: unexpected,
      appendToStreamsInTransaction: unexpected,
    };
    const context = {
      tenantId: parseTypedId("tnt_synthetic", "tnt"),
      audit: {
        performedByUserId: parseTypedId("usr_synthetic", "usr"),
        forAccountId: parseTypedId("acc_synthetic", "acc"),
      },
    };
    const inputs = [
      {
        streamId: "identity.user-preferences-usr_synthetic",
        expectedVersion: 10001,
        context,
        metadata: { preferenceWriteKeyHash: "synthetic" },
        events: [{ eventType: "identity.user-preferences.updated", payload: {} }],
      },
      {
        streamId: "identity.preference-write-attempt-synthetic",
        expectedVersion: "no_stream",
        context,
        events: [{ eventType: "identity.preference-write-attempt.committed", payload: {} }],
      },
    ] as const;
    const persistence = createIdentityMutationPersistence({ query: unexpected, connect: unexpected }, store, () => []);
    await expect(persistence.eventStore.appendToStreams!(inputs)).rejects.toBe(conflict);
    expect(append).toHaveBeenCalledExactlyOnceWith(inputs);
    expect(unexpected).not.toHaveBeenCalled();
  });

  it("reads only creation events for fenced enrollment in a mixed batch and never reads unrelated contributors", async () => {
    const { eventStore } = createInMemoryEventStore();
    const context = {
      tenantId: parseTypedId("tnt_synthetic", "tnt"),
      audit: {
        performedByUserId: parseTypedId("usr_synthetic", "usr"),
        forAccountId: parseTypedId("acc_synthetic", "acc"),
      },
    };
    await eventStore.appendToStream({
      streamId: "identity.account-acc_synthetic",
      expectedVersion: "no_stream",
      context,
      events: [{ eventType: "identity.account.created", payload: { accountId: "acc_synthetic" } }],
    });
    const query = vi.fn(async (_sql: string, _values?: readonly unknown[]) => ({ rows: [] }));
    const read = vi.fn(eventStore.readStream);
    const transactionRead = vi.fn<PostgresEventStore["readStreamInTransaction"]>(async (_db, input) =>
      eventStore.readStream(input),
    );
    const client = { query, release: vi.fn() };
    const store: PostgresEventStore = {
      ...eventStore,
      readStream: read,
      readStreamInTransaction: transactionRead,
      appendToStreamInTransaction: async (_db, input) => eventStore.appendToStream(input),
      appendToStreamsInTransaction: async (_db, inputs) => eventStore.appendToStreams!(inputs),
    };
    const persistence = createIdentityMutationPersistence({ query, connect: async () => client }, store, () => []);
    await persistence.eventStore.appendToStreams!([
      {
        streamId: "identity.account-acc_synthetic",
        expectedVersion: 1,
        context,
        events: [{ eventType: "identity.account.profile-updated", payload: {} }],
      },
      {
        streamId: "identity.api-key-key_synthetic",
        expectedVersion: "no_stream",
        context,
        events: [{ eventType: "identity.api-key.used", payload: {} }],
      },
    ]);
    expect(read).toHaveBeenCalledExactlyOnceWith({
      streamId: "identity.account-acc_synthetic",
      fromVersion: 1,
      limit: 1,
    });
    expect(transactionRead).toHaveBeenCalledExactlyOnceWith(client, {
      streamId: "identity.account-acc_synthetic",
      fromVersion: 1,
      limit: 1,
    });
    expect(query.mock.calls.some(([sql]) => String(sql).includes("event_subscription"))).toBe(false);
  });
  it.each(["identity.api-key-key_synthetic9506", "identity.user-preferences-usr_synthetic9506"])(
    "passes through a 10,001-event %s stream without reads or eligibility SQL",
    async (streamId) => {
      const { eventStore } = createInMemoryEventStore();
      const context = {
        tenantId: parseTypedId("tnt_synthetic", "tnt"),
        audit: {
          performedByUserId: parseTypedId("usr_synthetic", "usr"),
          forAccountId: parseTypedId("acc_synthetic", "acc"),
        },
      };
      const eventType = streamId.startsWith("identity.api-key-")
        ? "identity.api-key.used"
        : "identity.user-preferences.updated";
      await eventStore.appendToStream({
        streamId,
        expectedVersion: "no_stream",
        context,
        events: Array.from({ length: 10001 }, () => ({ eventType, payload: {} })),
      });
      const unexpected = vi.fn(async () => {
        throw new Error("unexpected eligibility SQL");
      });
      const read = vi.fn(eventStore.readStream);
      const append = vi.fn(eventStore.appendToStreams!);
      const store: PostgresEventStore = {
        ...eventStore,
        readStream: read,
        appendToStreams: append,
        appendToStreamInTransaction: unexpected,
        appendToStreamsInTransaction: unexpected,
        readStreamInTransaction: unexpected,
      };
      const persistence = createIdentityMutationPersistence(
        { query: unexpected, connect: unexpected },
        store,
        () => [],
      );
      const inputs = [
        {
          streamId,
          expectedVersion: 10001,
          context,
          metadata: { preferenceWriteKeyHash: "synthetic-key-hash" },
          events: [{ eventType, payload: {} }],
        },
      ] as const;
      await persistence.eventStore.appendToStreams!(inputs);
      expect(await eventStore.readStream({ streamId, fromVersion: 10002 })).toHaveLength(1);
      expect(append).toHaveBeenCalledWith(inputs);
      expect(read).not.toHaveBeenCalled();
      expect(unexpected).not.toHaveBeenCalled();
      await expect(persistence.eventStore.appendToStreams!(inputs)).rejects.toMatchObject({
        code: "concurrency_conflict",
      });
      expect(read).not.toHaveBeenCalled();
    },
  );
  it("leaves unrelated capability authority appends on their existing EventStore transaction", async () => {
    const { eventStore } = createInMemoryEventStore();
    const unexpected = vi.fn(async () => {
      throw new Error("unexpected eligibility SQL");
    });
    const pool: PgTransactionalPool = { query: unexpected, connect: unexpected };
    const store: PostgresEventStore = {
      ...eventStore,
      appendToStreamInTransaction: unexpected,
      appendToStreamsInTransaction: unexpected,
      readStreamInTransaction: unexpected,
    };
    const persistence = createIdentityMutationPersistence(pool, store, () => []);
    await persistence.eventStore.appendToStream({
      streamId: "identity.account-capability-acc_synthetic",
      expectedVersion: "no_stream",
      context: {
        tenantId: parseTypedId("tnt_synthetic", "tnt"),
        audit: {
          performedByUserId: parseTypedId("usr_synthetic", "usr"),
          forAccountId: parseTypedId("acc_synthetic", "acc"),
        },
      },
      events: [{ eventType: "identity.account-capability.assigned", payload: { capabilityKey: "synthetic" } }],
    });
    expect(await eventStore.readStream({ streamId: "identity.account-capability-acc_synthetic" })).toHaveLength(1);
    expect(unexpected).not.toHaveBeenCalled();
  });
  it("enrolls direct registration, status, membership and Consent writers before stream allocation", () => {
    expect(eligibilityScopeKeys("tnt_test", "identity.account-acc_a", [])).toEqual([
      JSON.stringify(["identity", "tnt_test", "account", "acc_a"]),
    ]);
    expect(
      eligibilityScopeKeys("tnt_test", "identity.membership-mbr_a", [
        { eventType: "identity.membership.granted", payload: { accountId: "acc_a" } },
      ]),
    ).toEqual([JSON.stringify(["identity", "tnt_test", "account", "acc_a"])]);
    const record = {
      eventType: "identity.consent.recorded",
      payload: { subjectType: "user", userId: "usr_a", policyKey: "terms" },
    };
    expect(eligibilityScopeKeys("tnt_test", "identity.consent-cns_a", [record])).toEqual([
      JSON.stringify(["identity", "tnt_test", "consent", "user", "usr_a", "terms"]),
    ]);
    expect(() => eligibilityScopeKeys("tnt_test", "identity.consent-cns_a", [])).toThrow("INDETERMINATE");
  });
  it("sorts and deduplicates scope locks before any stream locks", async () => {
    const calls: string[] = [];
    const db: PgQueryable = {
      query: async (_sql: string, values?: readonly unknown[]) => {
        calls.push(String(values?.[0]));
        return { rows: [] };
      },
    };
    await lockEligibilityScopes(db, ["b", "a", "b"]);
    expect(calls).toEqual(["a", "b"]);
  });
});
