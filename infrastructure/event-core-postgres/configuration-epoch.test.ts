import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { ConfigurationEpochError, type ConfigurationEpochGrant } from "@chase-sets/event-core/configuration-epoch";
import {
  CONFIGURATION_EPOCH_LOCK_SQL,
  createPostgresConfigurationEpochStore,
  lockConfigurationGrantVectorInTransaction,
  validateConfigurationGrantVectorInTransaction,
} from "./configuration-epoch";
import type { PgQueryable, PgTransactionalPool } from "./types";

const grant: ConfigurationEpochGrant = {
  key: "owner/key",
  sourceIncarnation: "source-1",
  keyCreationEpoch: 3,
  epoch: 3,
  consumer: { storeId: "consumer", incarnation: "consumer-1" },
  topologyRevision: 1,
};
const empty = {
  isolation: "read committed",
  held: true,
  identities: [{ store_id: "consumer", incarnation: "consumer-1" }],
  heads: [],
  records: [],
  now: "2026-01-01T00:00:00Z",
};

describe("consumer-local configuration validation read envelope", () => {
  it("orders journal rows by the numeric column rather than the text result alias", async () => {
    const pool = fakePool({});
    const store = createPostgresConfigurationEpochStore({
      pool,
      sourceIncarnation: "source-1",
      consumers: [],
      readCanonicalCreation: async () => ({ kind: "CREATED", sourceIncarnation: "source-1", keyCreationEpoch: 0 }),
    });
    await store.status("account/existing");
    expect(
      pool.query.mock.calls.find(([sql]) => sql.includes("FROM event_configuration_guard_history"))?.[0],
    ).toContain("ORDER BY event_configuration_guard_history.sequence");
  });

  it("derives an absent source journal only from canonical creation without writing history", async () => {
    const pool = fakePool({});
    const readCanonicalCreation = vi.fn(async () => ({
      kind: "CREATED" as const,
      sourceIncarnation: "source-1",
      keyCreationEpoch: 0,
    }));
    const store = createPostgresConfigurationEpochStore({
      pool,
      sourceIncarnation: "source-1",
      consumers: [],
      readCanonicalCreation,
    });
    expect(await store.status("account/existing")).toMatchObject({ epoch: 0, status: "OPEN", pendingConsumers: [] });
    expect(readCanonicalCreation).toHaveBeenCalledOnce();
    expect(pool.query.mock.calls.some(([sql]) => /INSERT|UPDATE/u.test(sql))).toBe(false);
  });

  it("never repairs partial source history using canonical creation", async () => {
    const pool = fakePool({ event_configuration_journal_heads: [{ sequence: "1", digest: "partial" }] });
    const readCanonicalCreation = vi.fn(async () => ({
      kind: "CREATED" as const,
      sourceIncarnation: "source-1",
      keyCreationEpoch: 0,
    }));
    const store = createPostgresConfigurationEpochStore({
      pool,
      sourceIncarnation: "source-1",
      consumers: [],
      readCanonicalCreation,
    });
    await expect(store.status("account/existing")).rejects.toThrow("partial journal history");
    expect(readCanonicalCreation).not.toHaveBeenCalled();
  });

  it("validates the maximum 32-key vector in one read per key", async () => {
    const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [empty] });
    const grants = Array.from({ length: 32 }, (_, index) => ({ ...grant, key: `owner/${index}` }));
    await validateConfigurationGrantVectorInTransaction({ query }, grants);
    expect(query).toHaveBeenCalledTimes(32);
    expect(query.mock.calls.every(([, values]) => values?.length === 1)).toBe(true);
  });

  it.each([
    ["missing lock", { held: false }, "held guard lock"],
    ["old snapshot", { isolation: "repeatable read" }, "READ COMMITTED"],
    ["old incarnation", { identities: [{ store_id: "consumer", incarnation: "old" }] }, "incarnation"],
    ["missing identity", { identities: [] }, "incarnation"],
    ["partial history", { heads: [{ sequence: "1", digest: "bad" }] }, "partial journal"],
    ["invalid clock", { now: "invalid" }, "clock"],
  ])("refuses %s in the same consumer-local read", async (_name, state, message) => {
    const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [{ ...empty, ...state }] });
    await expect(validateConfigurationGrantVectorInTransaction({ query }, [grant])).rejects.toThrow(message);
    expect(query).toHaveBeenCalledOnce();
  });

  it("replays the canonical closed-through journal instead of admitting an old epoch", async () => {
    const record = {
      kind: "CLOSED_THROUGH",
      guard: { sourceIncarnation: "source-1", keyCreationEpoch: 3, closedThroughEpoch: 3, topologyRevision: 1 },
    };
    const digest = createHash("sha256").update("0".repeat(64)).update(JSON.stringify(record)).digest("hex");
    const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({
      rows: [{ ...empty, heads: [{ sequence: "1", digest }], records: [{ sequence: "1", digest, record }] }],
    });
    await expect(validateConfigurationGrantVectorInTransaction({ query }, [grant])).rejects.toThrow("closed-through");
    await expect(
      validateConfigurationGrantVectorInTransaction({ query }, [{ ...grant, epoch: 4 }]),
    ).resolves.toBeUndefined();
  });
});

const EXCLUSIVE_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('configuration_epoch:' || $1::text, 0))";
const JOURNAL_READ = "FROM event_configuration_journal_heads";

/** One recorded client per pool; a SELECT answers with its table's rows, every other statement with none. */
function fakePool(tables: Readonly<Record<string, readonly Record<string, unknown>[]>>) {
  const query = vi.fn<PgQueryable["query"]>().mockImplementation(async (sql) => ({
    rows: [...(Object.entries(tables).find(([table]) => sql.includes(`FROM ${table}`))?.[1] ?? [])],
  }));
  return { query, connect: async () => ({ query, release: () => undefined }) };
}

/** The tables of an owner whose source journal holds these records. */
function sourceJournal(records: readonly Readonly<Record<string, unknown>>[]) {
  let digest = "0".repeat(64);
  const history = records.map((record, index) => {
    digest = createHash("sha256").update(digest).update(JSON.stringify(record)).digest("hex");
    return { sequence: String(index + 1), record, digest };
  });
  return {
    event_configuration_journal_heads: [{ sequence: String(history.length), digest }],
    event_configuration_guard_history: history,
  };
}

describe("a closure its consumer cannot confirm", () => {
  const closing = [
    { kind: "CREATED", sourceIncarnation: grant.sourceIncarnation, keyCreationEpoch: grant.keyCreationEpoch },
    { kind: "REGISTERED", consumer: grant.consumer },
    { kind: "CLOSING", epoch: grant.epoch, topologyRevision: grant.topologyRevision },
  ];
  const blocked = { kind: "BLOCKED", reason: "consumer consumer closure unavailable" };
  async function drive(pool: PgTransactionalPool | null, records: readonly Readonly<Record<string, unknown>>[]) {
    const owner = fakePool(sourceJournal(records));
    const status = await createPostgresConfigurationEpochStore({
      pool: owner,
      sourceIncarnation: grant.sourceIncarnation,
      consumers: pool ? [{ identity: grant.consumer, pool }] : [],
    }).driveClosure(grant.key);
    const appended = owner.query.mock.calls.flatMap(([sql, values]) =>
      sql.startsWith("INSERT INTO event_configuration_guard_history") ? [JSON.parse(String(values?.[3]))] : [],
    );
    return { status, appended };
  }
  const unreachable = (error: Error): PgTransactionalPool => ({
    query: vi.fn(),
    connect: async () => {
      throw error;
    },
  });

  it.each([
    ["a store without a route", null, "Configuration epoch: unavailable store consumer"],
    [
      "a replaced store",
      fakePool({ event_configuration_store_identity: [{ store_id: "consumer", incarnation: "replaced" }] }),
      "Configuration epoch: unknown or old consumer store incarnation",
    ],
  ])("reports %s as permanent, with its reason", async (_name, pool, reason) => {
    const { status, appended } = await drive(pool, closing);
    expect(status).toMatchObject({ pendingConsumers: [grant.consumer], permanent: true, reason });
    expect(appended).toEqual([blocked]);
  });

  it.each([
    ["a refused connection", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })],
    ["a step out of time", new ConfigurationEpochError("participation query timed out; closure remains pending")],
  ])("leaves %s open to another attempt, with its reason", async (_name, error) => {
    const { status } = await drive(unreachable(error), closing);
    expect(status).toMatchObject({ pendingConsumers: [grant.consumer], reason: error.message });
    expect(status.permanent).toBeUndefined();
  });

  it("does not record the same block again", async () => {
    const { status, appended } = await drive(null, [...closing, blocked]);
    expect(status).toMatchObject({ status: "BLOCKED", permanent: true });
    expect(appended).toEqual([]);
  });
});

describe("configuration-epoch lock order", () => {
  it("closes a consumer under its key's EXCLUSIVE lock before reading the consumer journal", async () => {
    const owner = fakePool(
      sourceJournal([
        { kind: "CREATED", sourceIncarnation: grant.sourceIncarnation, keyCreationEpoch: grant.keyCreationEpoch },
        { kind: "REGISTERED", consumer: grant.consumer },
      ]),
    );
    const consumer = fakePool({ event_configuration_store_identity: empty.identities });
    const store = createPostgresConfigurationEpochStore({
      pool: owner,
      sourceIncarnation: grant.sourceIncarnation,
      consumers: [{ identity: grant.consumer, pool: consumer }],
    });
    await store.retireConsumer(grant.key, grant.consumer);
    expect(
      consumer.query.mock.calls.filter(([sql]) => sql === EXCLUSIVE_LOCK_SQL || sql.includes(JOURNAL_READ)),
    ).toEqual([
      [EXCLUSIVE_LOCK_SQL, [grant.key]],
      [expect.stringContaining(JOURNAL_READ), ["consumer", grant.key]],
    ]);
  });

  it("locks each grant key once, in contract order, before any validation read", async () => {
    const query = vi.fn<PgQueryable["query"]>().mockResolvedValue({ rows: [empty] });
    const grants = Array.from({ length: 32 }, (_, index) => ({ ...grant, key: `owner/${31 - index}` }));
    await lockConfigurationGrantVectorInTransaction({ query }, grants);
    await validateConfigurationGrantVectorInTransaction({ query }, grants);
    const contractOrder = grants.map(({ key }) => key).sort();
    expect(
      query.mock.calls.filter(([sql]) => sql === CONFIGURATION_EPOCH_LOCK_SQL || sql.includes("FROM pg_locks")),
    ).toEqual([
      ...contractOrder.map((key) => [CONFIGURATION_EPOCH_LOCK_SQL, [key]]),
      ...contractOrder.map((key) => [expect.stringContaining("FROM pg_locks"), [key]]),
    ]);
  });
});
