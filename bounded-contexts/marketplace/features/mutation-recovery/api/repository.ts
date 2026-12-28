import type { DomainEvent } from "@chase-sets/event-core/domain";
import type { DomainEventCodec } from "@chase-sets/event-core/codec";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { StoredEvent } from "@chase-sets/event-core/storage";
import { readMarketplaceRecoveryHistory } from "../domain/history";
import { MarketplaceAttemptError } from "./attempt";

/** True when a history was read but can't be understood, so reading it again gives the same answer. */
export function isUnreadableHistory(error: unknown): boolean {
  return error instanceof MarketplaceAttemptError && error.code === "history_incomplete" && error.cause === undefined;
}

export function marketplaceRecoveryLoader<S, E extends DomainEvent>(
  store: Pick<EventStore, "readStream">,
  initial: S,
  codec: DomainEventCodec<E>,
  evolve: (state: S, event: E) => S,
) {
  return async (streamId: string) => {
    let readFailure: unknown;
    const history = await readMarketplaceRecoveryHistory(
      {
        readStream: async (request) => {
          try {
            return await store.readStream(request);
          } catch (error) {
            readFailure = error;
            throw error;
          }
        },
      },
      streamId,
      { state: initial, version: 0, events: [] as E[], storedEvents: [] as StoredEvent[] },
      (loaded, event) => {
        const decoded = codec.decode(event);
        loaded.events.push(decoded);
        loaded.storedEvents.push(event);
        return {
          state: evolve(loaded.state, decoded),
          version: event.streamVersion,
          events: loaded.events,
          storedEvents: loaded.storedEvents,
        };
      },
    );
    if (!history.complete)
      throw new MarketplaceAttemptError(
        "history_incomplete",
        "Marketplace recovery history is incomplete.",
        undefined,
        readFailure === undefined ? undefined : { cause: readFailure },
      );
    return history.state;
  };
}
