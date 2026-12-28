import {
  EventStreamInvalidHistoryError,
  EventStreamTooLongError,
  readCompleteStream,
} from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { StoredEvent } from "@chase-sets/event-core/storage";

export const MAX_MARKETPLACE_RECOVERY_HISTORY_EVENTS = 10_000;

type IncompleteHistory = {
  complete: false;
  reason: "history-incomplete";
  /** Why the store did not answer. Absent when it did and the history itself can't be understood. */
  readFailure?: unknown;
};

export async function readMarketplaceRecoveryHistory<T>(
  reader: Pick<EventStore, "readStream">,
  streamId: string,
  initial: T,
  fold: (state: T, event: StoredEvent) => T,
): Promise<{ complete: true; state: T } | IncompleteHistory> {
  let events: readonly StoredEvent[];
  try {
    events = await readCompleteStream(reader, { streamId, maxEvents: MAX_MARKETPLACE_RECOVERY_HISTORY_EVENTS });
  } catch (error) {
    const answered = error instanceof EventStreamInvalidHistoryError || error instanceof EventStreamTooLongError;
    return { complete: false, reason: "history-incomplete", ...(answered ? {} : { readFailure: error }) };
  }
  try {
    return {
      complete: true,
      state: events.reduce((state, event) => {
        if (event.streamId !== streamId) throw new Error("Recovery history changed stream identity.");
        return fold(state, event);
      }, initial),
    };
  } catch {
    return { complete: false, reason: "history-incomplete" };
  }
}
