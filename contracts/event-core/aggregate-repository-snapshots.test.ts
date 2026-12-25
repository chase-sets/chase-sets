import { describe, expect, it, vi } from "vitest";
import { createAggregateRepository } from "./aggregate-repository-internal";
import type { AggregateSnapshotStore, StoredAggregateSnapshot } from "./aggregate-snapshot-store";
import { createPassthroughDomainEventCodec } from "./codec";
import { createAggregateCommandHandler } from "./aggregate-command-handler";
import type { EventStore } from "./event-store";
import type { DomainEvent } from "./domain";
import type { ExpectedStreamVersion, StoredEvent } from "./storage";

type CounterEvent = DomainEvent<"counter.incremented", { by: number }>;
type CounterCommand = Readonly<{ type: "Increment"; by: number }>;

const SCHEMA_VERSION = 1;

const context = {
  tenantId: "tnt_1" as never,
  audit: {
    performedByUserId: "usr_1" as never,
    forAccountId: "acc_1" as never,
  },
};

function buildStoredEvents(
  streamId: string,
  byPerEvent: readonly number[],
): StoredEvent<"counter.incremented", { by: number }>[] {
  return byPerEvent.map((by, index) => ({
    eventId: `evt_${index + 1}` as never,
    streamId,
    streamVersion: index + 1,
    globalPosition: String(index + 1) as never,
    tenantId: "tnt_1" as never,
    eventType: "counter.incremented",
    payload: { by },
    metadata: {},
    occurredAt: "2026-07-10T00:00:00.000Z" as never,
    recordedAt: "2026-07-10T00:00:00.000Z" as never,
    performedByUserId: "usr_1" as never,
    forAccountId: "acc_1" as never,
  }));
}

function createFakeEventStore(storedEvents: readonly StoredEvent<"counter.incremented", { by: number }>[]): EventStore {
  return {
    readStream: vi.fn(async (input) =>
      storedEvents.filter((event) => event.streamVersion >= (input.fromVersion ?? 1)).slice(0, input.limit ?? 500),
    ),
    appendToStream: vi.fn(async () => []),
    readAll: vi.fn(async () => []),
  };
}

function createInMemorySnapshotStore<State>(): AggregateSnapshotStore<State> & {
  snapshotsByStreamId: Map<string, StoredAggregateSnapshot<State>>;
} {
  const snapshotsByStreamId = new Map<string, StoredAggregateSnapshot<State>>();
  return {
    snapshotsByStreamId,
    loadLatest: async (streamId) => snapshotsByStreamId.get(streamId) ?? null,
    save: async (snapshot) => {
      snapshotsByStreamId.set(snapshot.streamId, {
        ...snapshot,
        updatedAt: "2026-07-10T00:00:00.000Z" as never,
      });
    },
  };
}

// Deterministic PRNG so property trials are reproducible across runs.
function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state |= 0;
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const evolve = (state: number, event: CounterEvent) => state + event.data.by;

describe("aggregate repository snapshots (m113)", () => {
  it("produces load() state identical to full replay across random event sequences and snapshot cut points", async () => {
    const random = mulberry32(42);
    const streamId = "counter-property";

    for (let trial = 0; trial < 60; trial += 1) {
      const eventCount = Math.floor(random() * 220);
      const byPerEvent = Array.from({ length: eventCount }, () => Math.floor(random() * 9) - 4);
      const storedEvents = buildStoredEvents(streamId, byPerEvent);
      const referenceState = byPerEvent.reduce((state, by) => state + by, 0);
      const referenceVersion = eventCount;

      // No-snapshot repository: ground truth via full replay.
      const baselineRepository = createAggregateRepository<number, CounterEvent>({
        eventStore: createFakeEventStore(storedEvents),
        codec: createPassthroughDomainEventCodec<CounterEvent>(),
        initialState: () => 0,
        evolve,
      });
      const baseline = await baselineRepository.load(streamId);
      expect(baseline.state).toBe(referenceState);
      expect(baseline.version).toBe(referenceVersion);

      // Snapshot-assisted repository: pre-seed a snapshot at a random cut
      // point (including "no snapshot" via cutVersion 0) and confirm load()
      // still lands on exactly the same state/version as full replay.
      const cutVersion = eventCount === 0 ? 0 : Math.floor(random() * (eventCount + 1));
      const snapshotStore = createInMemorySnapshotStore<number>();
      if (cutVersion > 0) {
        const stateAtCut = byPerEvent.slice(0, cutVersion).reduce((state, by) => state + by, 0);
        await snapshotStore.save({
          streamId,
          streamVersion: cutVersion,
          schemaVersion: SCHEMA_VERSION,
          state: stateAtCut,
        });
      }

      const snapshotRepository = createAggregateRepository<number, CounterEvent>({
        eventStore: createFakeEventStore(storedEvents),
        codec: createPassthroughDomainEventCodec<CounterEvent>(),
        initialState: () => 0,
        evolve,
        snapshots: {
          store: snapshotStore,
          schemaVersion: SCHEMA_VERSION,
          everyNEvents: 1,
        },
      });
      const snapshotAssisted = await snapshotRepository.load(streamId);

      expect(snapshotAssisted.state).toBe(referenceState);
      expect(snapshotAssisted.version).toBe(referenceVersion);
      expect(snapshotAssisted.events).toHaveLength(eventCount - cutVersion);
    }
  });

  it("only reads events after the snapshot's stream version", async () => {
    const streamId = "counter-tail-read";
    const storedEvents = buildStoredEvents(streamId, [1, 2, 3, 4, 5]);
    const snapshotStore = createInMemorySnapshotStore<number>();
    await snapshotStore.save({ streamId, streamVersion: 3, schemaVersion: SCHEMA_VERSION, state: 6 });
    const eventStore = createFakeEventStore(storedEvents);

    const repository = createAggregateRepository<number, CounterEvent>({
      eventStore,
      codec: createPassthroughDomainEventCodec<CounterEvent>(),
      initialState: () => 0,
      evolve,
      snapshots: { store: snapshotStore, schemaVersion: SCHEMA_VERSION, everyNEvents: 1 },
    });

    await expect(repository.load(streamId)).resolves.toMatchObject({ state: 15, version: 5 });
    expect(eventStore.readStream).toHaveBeenCalledWith({ streamId, fromVersion: 4, limit: 500 });
  });

  it("falls back to full replay when the stored snapshot's schemaVersion does not match", async () => {
    const streamId = "counter-schema-mismatch";
    const storedEvents = buildStoredEvents(streamId, [1, 2, 3]);
    const snapshotStore = createInMemorySnapshotStore<number>();
    await snapshotStore.save({ streamId, streamVersion: 2, schemaVersion: 99, state: -1000 });
    const eventStore = createFakeEventStore(storedEvents);

    const repository = createAggregateRepository<number, CounterEvent>({
      eventStore,
      codec: createPassthroughDomainEventCodec<CounterEvent>(),
      initialState: () => 0,
      evolve,
      snapshots: { store: snapshotStore, schemaVersion: SCHEMA_VERSION, everyNEvents: 1 },
    });

    await expect(repository.load(streamId)).resolves.toMatchObject({ state: 6, version: 3 });
    expect(eventStore.readStream).toHaveBeenNthCalledWith(1, { streamId, fromVersion: 1, limit: 500 });
  });

  it("falls back to full replay cleanly when the snapshot store read throws", async () => {
    const streamId = "counter-corrupt-read";
    const storedEvents = buildStoredEvents(streamId, [1, 2, 3]);
    const eventStore = createFakeEventStore(storedEvents);
    const brokenSnapshotStore: AggregateSnapshotStore<number> = {
      loadLatest: async () => {
        throw new Error("snapshot row is corrupt");
      },
      save: async () => undefined,
    };

    const repository = createAggregateRepository<number, CounterEvent>({
      eventStore,
      codec: createPassthroughDomainEventCodec<CounterEvent>(),
      initialState: () => 0,
      evolve,
      snapshots: { store: brokenSnapshotStore, schemaVersion: SCHEMA_VERSION, everyNEvents: 1 },
    });

    await expect(repository.load(streamId)).resolves.toMatchObject({ state: 6, version: 3 });
  });

  it("falls back to full replay cleanly when no snapshot has ever been written", async () => {
    const streamId = "counter-missing-snapshot";
    const storedEvents = buildStoredEvents(streamId, [1, 2, 3]);
    const eventStore = createFakeEventStore(storedEvents);
    const snapshotStore = createInMemorySnapshotStore<number>();

    const repository = createAggregateRepository<number, CounterEvent>({
      eventStore,
      codec: createPassthroughDomainEventCodec<CounterEvent>(),
      initialState: () => 0,
      evolve,
      snapshots: { store: snapshotStore, schemaVersion: SCHEMA_VERSION, everyNEvents: 1 },
    });

    await expect(repository.load(streamId)).resolves.toMatchObject({ state: 6, version: 3 });
    expect(eventStore.readStream).toHaveBeenNthCalledWith(1, { streamId, fromVersion: 1, limit: 500 });
  });

  describe("when a snapshot is saved", () => {
    const streamId = "counter-interval";

    /** A counter that saves every three events, on a stream other writers can append to. */
    function openCounter(history: number, schemaVersion = SCHEMA_VERSION) {
      const stream = buildStoredEvents(
        streamId,
        Array.from({ length: history }, () => 1),
      );
      const otherWriter = (events: number) => {
        stream.push(
          ...buildStoredEvents(
            streamId,
            Array.from({ length: stream.length + events }, () => 1),
          ).slice(stream.length),
        );
      };
      const eventStore: EventStore = {
        ...createFakeEventStore(stream),
        appendToStream: vi.fn<EventStore["appendToStream"]>(async (input) => {
          if (input.expectedVersion !== "any" && input.expectedVersion !== stream.length) {
            throw Object.assign(new Error("The stream moved on."), { code: "concurrency_conflict" });
          }
          otherWriter(input.events.length);
          return stream.slice(-input.events.length);
        }),
      };
      const store = createInMemorySnapshotStore<number>();
      const save = vi.spyOn(store, "save");
      const { commandHandler } = createAggregateCommandHandler<number, CounterCommand, CounterEvent>({
        eventStore,
        codec: createPassthroughDomainEventCodec<CounterEvent>(),
        initialState: () => 0,
        evolve,
        decide: (_state, command) =>
          Array.from({ length: command.by }, () => ({ type: "counter.incremented" as const, data: { by: 1 } })),
        snapshots: { store, schemaVersion, everyNEvents: 3 },
      });
      /** Commits `events` events in one command and lets its save finish. */
      const commit = async (events = 1, expectedVersion?: ExpectedStreamVersion) => {
        const result = await commandHandler({
          streamId,
          command: { type: "Increment", by: events },
          context,
          ...(expectedVersion === undefined ? {} : { expectedVersion }),
        });
        await new Promise((resolve) => setImmediate(resolve));
        return result;
      };
      return {
        commit,
        otherWriter,
        eventStore,
        store,
        save,
        saved: () => save.mock.calls.map(([s]) => s.streamVersion),
      };
    }

    it("saves once per interval while one writer appends", async () => {
      const counter = openCounter(0);
      for (let command = 0; command < 10; command += 1) await counter.commit();
      expect(counter.saved()).toEqual([3, 6, 9]);
      expect(counter.store.snapshotsByStreamId.get(streamId)).toMatchObject({ streamVersion: 9, state: 9 });
    });

    it("saves on the next command when another writer completed the interval", async () => {
      const counter = openCounter(0);
      await counter.commit(3);
      counter.otherWriter(4);
      await counter.commit();
      expect(counter.saved()).toEqual([3, 8]);
      expect(counter.store.snapshotsByStreamId.get(streamId)).toMatchObject({ streamVersion: 8, state: 8 });
    });

    it("saves a long stream without a snapshot once, not on every command", async () => {
      const counter = openCounter(100);
      for (let command = 0; command < 3; command += 1) await counter.commit();
      expect(counter.saved()).toEqual([101]);
    });

    it("saves one snapshot, of the last version, for a command that spans several intervals", async () => {
      const counter = openCounter(0);
      await counter.commit(8);
      expect(counter.saved()).toEqual([8]);
      expect(counter.store.snapshotsByStreamId.get(streamId)).toMatchObject({ streamVersion: 8, state: 8 });
    });

    it("tries again on the next command after a save failed", async () => {
      const counter = openCounter(2);
      counter.save.mockRejectedValueOnce(new Error("snapshot write failed"));
      await counter.commit();
      expect(counter.store.snapshotsByStreamId.has(streamId)).toBe(false);
      await counter.commit();
      await counter.commit();
      expect(counter.saved()).toEqual([3, 4]);
    });

    it("saves nothing for a command that lost its race, and once for the retry", async () => {
      const counter = openCounter(2);
      vi.mocked(counter.eventStore.appendToStream).mockImplementationOnce(async () => {
        counter.otherWriter(1);
        throw Object.assign(new Error("The stream moved on."), { code: "concurrency_conflict" });
      });
      await expect(counter.commit()).rejects.toThrow("The stream moved on.");
      expect(counter.saved()).toEqual([]);
      await counter.commit();
      expect(counter.saved()).toEqual([4]);
      expect(counter.store.snapshotsByStreamId.get(streamId)).toMatchObject({ state: 4 });
    });

    it("saves nothing when the append only replays an event already stored", async () => {
      const counter = openCounter(5);
      vi.mocked(counter.eventStore.appendToStream).mockImplementationOnce(async () =>
        buildStoredEvents(streamId, [1, 1, 1, 1, 1]).slice(-1),
      );
      await expect(counter.commit()).resolves.toMatchObject({ version: 5 });
      expect(counter.saved()).toEqual([]);
      await counter.commit();
      expect(counter.store.snapshotsByStreamId.get(streamId)).toMatchObject({ streamVersion: 6, state: 6 });
    });

    it("saves nothing when the append replays one event and stores another", async () => {
      const counter = openCounter(5);
      vi.mocked(counter.eventStore.appendToStream).mockImplementationOnce(async () => {
        counter.otherWriter(1);
        return buildStoredEvents(streamId, [1, 1, 1, 1, 1, 1]).slice(-2);
      });
      // Version 6 holds 6, but the command folded the replayed event a second time.
      await expect(counter.commit(2)).resolves.toMatchObject({ version: 6, state: 7 });
      expect(counter.saved()).toEqual([]);
      await counter.commit();
      expect(counter.store.snapshotsByStreamId.get(streamId)).toMatchObject({ streamVersion: 7, state: 7 });
    });

    it.each<[string, ExpectedStreamVersion]>([
      ["any version", "any"],
      ["a version ahead of its load", 7],
    ])("saves nothing when a command that expected %s appended after another writer", async (_label, expected) => {
      const counter = openCounter(5);
      vi.mocked(counter.eventStore.readStream).mockImplementationOnce(async () => {
        const loaded = buildStoredEvents(streamId, [1, 1, 1, 1, 1]);
        counter.otherWriter(2);
        return loaded;
      });
      // Version 8 holds 8, but the command never saw the other writer's two events.
      await expect(counter.commit(1, expected)).resolves.toMatchObject({ version: 8, state: 6 });
      expect(counter.saved()).toEqual([]);
      await counter.commit();
      expect(counter.store.snapshotsByStreamId.get(streamId)).toMatchObject({ streamVersion: 9, state: 9 });
    });

    it("does not queue more saves, or hold up commands, behind one that is still running", async () => {
      const counter = openCounter(2);
      let finishSave = () => {};
      counter.save.mockImplementationOnce(() => new Promise((resolve) => (finishSave = resolve)));
      for (let command = 0; command < 5; command += 1) await counter.commit();
      expect(counter.saved()).toEqual([3]);
      finishSave();
      await new Promise((resolve) => setImmediate(resolve));
      await counter.commit();
      expect(counter.saved()).toEqual([3, 8]);
    });

    it.each([
      ["older", 1],
      ["newer", 3],
    ])("replaces a snapshot of an %s schema on the next command", async (_label, storedSchemaVersion) => {
      const counter = openCounter(6, 2);
      await counter.store.save({ streamId, streamVersion: 6, schemaVersion: storedSchemaVersion, state: -1000 });
      counter.save.mockClear();
      await expect(counter.commit()).resolves.toMatchObject({ state: 7 });
      await counter.commit();
      expect(counter.saved()).toEqual([7]);
    });
  });

  it("never fails a command when the write-behind snapshot save rejects", async () => {
    const streamId = "counter-write-behind-failure";
    const onSnapshotWriteFailed = vi.fn();
    const eventStore: EventStore = {
      readStream: vi.fn(async () => []),
      appendToStream: vi.fn<EventStore["appendToStream"]>(async (input) =>
        input.events.map((event, index) => ({
          eventId: `evt_${index + 1}` as never,
          streamId: input.streamId,
          streamVersion: index + 1,
          globalPosition: String(index + 1) as never,
          tenantId: "tnt_1" as never,
          eventType: event.eventType,
          payload: event.payload,
          metadata: event.metadata ?? {},
          occurredAt: "2026-07-10T00:00:00.000Z" as never,
          recordedAt: "2026-07-10T00:00:00.000Z" as never,
          performedByUserId: "usr_1" as never,
          forAccountId: "acc_1" as never,
        })),
      ),
      readAll: vi.fn(async () => []),
    };
    const failingSnapshotStore: AggregateSnapshotStore<number> = {
      loadLatest: async () => null,
      save: async () => {
        throw new Error("snapshot write failed");
      },
    };

    const { commandHandler } = createAggregateCommandHandler<number, CounterCommand, CounterEvent>({
      eventStore,
      codec: createPassthroughDomainEventCodec<CounterEvent>(),
      initialState: () => 0,
      evolve,
      decide: (_state, command) => [{ type: "counter.incremented" as const, data: { by: command.by } }],
      snapshots: { store: failingSnapshotStore, schemaVersion: SCHEMA_VERSION, everyNEvents: 1, onSnapshotWriteFailed },
    });

    await expect(commandHandler({ streamId, command: { type: "Increment", by: 4 }, context })).resolves.toMatchObject({
      state: 4,
      version: 1,
    });

    // Let the fire-and-forget snapshot save's rejection resolve.
    await vi.waitFor(() => {
      expect(onSnapshotWriteFailed).toHaveBeenCalledWith(expect.any(Error), { streamId, streamVersion: 1 });
    });
  });
});
