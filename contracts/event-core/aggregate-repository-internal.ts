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
      const stored = snapshots ? await loadStoredSnapshot(snapshots, streamId) : null;
      const snapshotBase = stored && stored.schemaVersion === snapshots?.schemaVersion ? stored : null;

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
        ...(snapshots ? { snapshotVersion: snapshotVersionToCountFrom(stored, snapshots.schemaVersion) } : {}),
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
            if (
              input.version - (input.loaded.snapshotVersion ?? 0) < snapshots.everyNEvents ||
              savingStreamIds.has(input.streamId)
            ) {
              return;
            }

            savingStreamIds.add(input.streamId);
            void (async () => {
              try {
                await snapshots.store.save({
                  streamId: input.streamId,
                  streamVersion: input.version,
                  schemaVersion: snapshots.schemaVersion,
                  state: input.state,
                });
              } catch (error) {
                snapshots.onSnapshotWriteFailed?.(error, {
                  streamId: input.streamId,
                  streamVersion: input.version,
                });
              } finally {
                savingStreamIds.delete(input.streamId);
              }
            })();
          },
        }
      : {}),
  };
}

type StoredSnapshot<State> = Readonly<{ streamVersion: number; schemaVersion: number; state: State }>;

/** Reads the latest snapshot for a stream. A failed read must fall back to full replay, as if none existed. */
async function loadStoredSnapshot<State>(
  snapshots: AggregateRepositorySnapshotConfig<State>,
  streamId: string,
): Promise<StoredSnapshot<State> | null> {
  try {
    return await snapshots.store.loadLatest(streamId);
  } catch {
    return null;
  }
}

/**
 * A snapshot of an older schema is replaced by the next command. One of a newer schema still counts, although
 * this image cannot fold from it: during a rollout both images would otherwise replace each other's snapshot
 * on every command.
 */
function snapshotVersionToCountFrom(stored: StoredSnapshot<unknown> | null, schemaVersion: number): number {
  return stored && stored.schemaVersion >= schemaVersion ? stored.streamVersion : 0;
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`AggregateRepositoryConfig.${label} must be a positive integer.`);
  }
}
