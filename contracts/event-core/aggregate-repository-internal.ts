import { foldEvents, type DomainEvent } from "./domain";
import { EventStreamTooLongError, readCompleteStream } from "./complete-stream";
import type {
  AggregateRepository,
  AggregateRepositoryConfig,
  AggregateRepositorySnapshotConfig,
} from "./aggregate-repository";

export function createAggregateRepository<State, Event extends DomainEvent>(
  config: AggregateRepositoryConfig<State, Event>,
): AggregateRepository<State, Event> {
  const snapshots = config.snapshots;
  const maxEvents = config.maxEvents;
  if (maxEvents !== undefined) {
    if (!Number.isSafeInteger(maxEvents) || maxEvents <= 0) {
      throw new Error("AggregateRepositoryConfig.maxEvents must be a positive safe integer.");
    }
    if (snapshots) {
      throw new Error("AggregateRepositoryConfig.maxEvents cannot be combined with snapshots.");
    }
  }
  if (snapshots) {
    assertPositiveInteger(snapshots.schemaVersion, "snapshots.schemaVersion");
    assertPositiveInteger(snapshots.everyNEvents, "snapshots.everyNEvents");
  }
  /** Until a save lands, every command on its stream finds the interval due; they must not queue up behind it. */
  const savingStreamIds = new Set<string>();

  return {
    load: async (streamId) => {
      const snapshotBase = snapshots ? await loadSnapshotBase(snapshots, streamId) : null;

      const storedEvents = await readCompleteStream(config.eventStore, {
        streamId,
        maxEvents,
        ...(config.omitPayloadOf ? { omitPayloadOf: config.omitPayloadOf } : {}),
        ...(snapshotBase ? { fromVersion: snapshotBase.streamVersion + 1 } : {}),
      });
      const domainEvents = storedEvents.map((storedEvent) =>
        config.codec.decode({
          eventType: storedEvent.eventType,
          payload: storedEvent.payload,
        }),
      );
      const baseState = snapshotBase ? snapshotBase.state : config.initialState();
      const state = foldEvents(baseState, config.evolve, domainEvents);
      const version = storedEvents.at(-1)?.streamVersion ?? snapshotBase?.streamVersion ?? 0;

      return {
        state,
        version,
        events: domainEvents,
        storedEvents,
        ...(snapshots ? { snapshotVersion: snapshotBase?.streamVersion ?? 0 } : {}),
      };
    },

    append: async (input) => {
      if (maxEvents !== undefined) {
        if (input.expectedVersion === "any") {
          throw new Error('Bounded aggregate repositories cannot append with expectedVersion="any".');
        }
        const predecessor = input.expectedVersion === "no_stream" ? 0 : input.expectedVersion;
        if (predecessor + input.events.length > maxEvents) {
          throw new EventStreamTooLongError(input.streamId, maxEvents);
        }
      }
      const encodedEvents = input.events.map((event, index) => {
        const encoded = config.codec.encode(event);
        const metadata = typeof input.metadata === "function" ? input.metadata(event, index) : input.metadata;

        return {
          ...encoded,
          metadata,
        };
      });

      return config.eventStore.appendToStream({
        streamId: input.streamId,
        ...(input.wakeSourceContextName ? { wakeSourceContextName: input.wakeSourceContextName } : {}),
        expectedVersion: input.expectedVersion,
        context: input.context,
        events: encodedEvents,
      });
    },

    ...(snapshots
      ? {
          scheduleSnapshot: (
            input: Parameters<NonNullable<AggregateRepository<State, Event>["scheduleSnapshot"]>>[0],
          ) => {
            const { loaded, storedEvents } = input;
            // Otherwise `state` is not the stream at that version: it folded a replayed event twice, or missed
            // events another writer appended after the load.
            const directlyFollowLoad = storedEvents.every(
              (event, index) => event.streamVersion === loaded.version + 1 + index,
            );
            if (storedEvents.length === 0 || !directlyFollowLoad) return;
            const streamVersion = loaded.version + storedEvents.length;
            if (streamVersion - (loaded.snapshotVersion ?? 0) < snapshots.everyNEvents) return;

            const saveUnlessSaving = async (save: () => Promise<void>) => {
              if (savingStreamIds.has(input.streamId)) return;
              savingStreamIds.add(input.streamId);
              try {
                await save();
              } catch (error) {
                snapshots.onSnapshotWriteFailed?.(error, { streamId: input.streamId, streamVersion });
              } finally {
                savingStreamIds.delete(input.streamId);
              }
            };
            void saveUnlessSaving(() =>
              snapshots.store.save(
                {
                  streamId: input.streamId,
                  streamVersion,
                  schemaVersion: snapshots.schemaVersion,
                  state: input.state,
                },
                saveUnlessSaving,
              ),
            );
          },
        }
      : {}),
  };
}

type SnapshotBase<State> = Readonly<{ streamVersion: number; state: State }>;

/**
 * Reads the latest snapshot for a stream, ignoring (never throwing on) a
 * missing row, a schema-version mismatch after an `evolve` change, or a
 * failed read -- every one of those cases must fall back to full replay
 * exactly as if no snapshot existed.
 */
async function loadSnapshotBase<State>(
  snapshots: AggregateRepositorySnapshotConfig<State>,
  streamId: string,
): Promise<SnapshotBase<State> | null> {
  try {
    const stored = await snapshots.store.loadLatest(streamId);
    if (!stored || stored.schemaVersion !== snapshots.schemaVersion) {
      return null;
    }
    return { streamVersion: stored.streamVersion, state: stored.state };
  } catch {
    return null;
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`AggregateRepositoryConfig.${label} must be a positive integer.`);
  }
}
