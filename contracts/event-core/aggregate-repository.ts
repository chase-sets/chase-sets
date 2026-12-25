import type { JsonObject } from "../primitives/json";
import type { AggregateEvolver, DomainEvent } from "./domain";
import type { AggregateSnapshotStore } from "./aggregate-snapshot-store";
import type { DomainEventCodec } from "./codec";
import type { EventStore } from "./event-store";
import type { EventStoreContext, ExpectedStreamVersion, StoredEvent } from "./storage";

export type LoadedAggregate<State, Event extends DomainEvent> = Readonly<{
  state: State;
  version: number;
  events: readonly Event[];
  storedEvents: readonly StoredEvent[];
  /** With `snapshots` only: the version of the snapshot this load folded from, or 0 without a usable one. */
  snapshotVersion?: number;
}>;

export type AppendDomainEventsInput<Event extends DomainEvent> = Readonly<{
  streamId: string;
  wakeSourceContextName?: string;
  expectedVersion: ExpectedStreamVersion;
  context: EventStoreContext;
  events: readonly Event[];
  metadata?: JsonObject | ((event: Readonly<Event>, index: number) => JsonObject | undefined);
}>;

/**
 * Per-aggregate snapshot opt-in (m113: aggregate snapshots in event-core).
 * Adoption is a repository config, never global: an aggregate that never
 * sets `snapshots` behaves exactly as before this feature existed.
 */
export type AggregateRepositorySnapshotConfig<State> = Readonly<{
  store: AggregateSnapshotStore<State>;
  /**
   * Bump whenever `evolve`'s fold shape changes in a way that would make an
   * old snapshot's `state` incompatible. A stored snapshot whose
   * `schemaVersion` does not match this value is treated as stale and
   * ignored -- `load()` falls back to full replay, exactly as if no
   * snapshot existed.
   */
  schemaVersion: number;
  /**
   * Write a snapshot after a command that leaves the stream at least this many events past the one its load
   * folded from. It does not matter who appended them, so an interval another writer completed, or whose
   * save failed, is saved by the next command.
   */
  everyNEvents: number;
  /**
   * Optional observer for write-behind snapshot failures. Snapshot writes
   * never block or fail the command that triggered them -- see
   * `scheduleSnapshot` on `AggregateRepository`.
   */
  onSnapshotWriteFailed?: (error: unknown, context: Readonly<{ streamId: string; streamVersion: number }>) => void;
}>;

export type ScheduleAggregateSnapshotInput<State> = Readonly<{
  streamId: string;
  /** The load the command decided from. */
  loaded: Readonly<{ version: number; snapshotVersion?: number }>;
  /** What the append returned for this stream. Nothing is saved unless these are exactly the next events after the load. */
  storedEvents: readonly Pick<StoredEvent, "streamVersion">[];
  /** The loaded state with the command's events folded in. */
  state: State;
}>;

export type AggregateRepository<State, Event extends DomainEvent> = Readonly<{
  load: (streamId: string) => Promise<LoadedAggregate<State, Event>>;
  append: (input: AppendDomainEventsInput<Event>) => Promise<readonly StoredEvent[]>;
  /**
   * Present only when the repository is configured with `snapshots`.
   * Schedules (never awaits) a write-behind snapshot save once the stream is
   * `everyNEvents` past the snapshot its load folded from. Called by the
   * command handler after a successful append with the fully-folded post-command state --
   * never in the append/command critical path, and never throws.
   */
  scheduleSnapshot?: (input: ScheduleAggregateSnapshotInput<State>) => void;
}>;

export type AggregateRepositoryConfig<State, Event extends DomainEvent> = Readonly<{
  eventStore: EventStore;
  codec: DomainEventCodec<Event>;
  initialState: () => State;
  evolve: AggregateEvolver<State, Event>;
  /** Complete-history and conditional-append limit. Cannot be combined with snapshots or expectedVersion="any". */
  maxEvents?: number | undefined;
  snapshots?: AggregateRepositorySnapshotConfig<State> | undefined;
  /**
   * Event types whose stored payload `evolve` does not read. `load` may hand
   * `evolve` an empty payload for them. See `ReadStreamInput.omitPayloadOf`.
   */
  omitPayloadOf?: readonly string[] | undefined;
}>;
