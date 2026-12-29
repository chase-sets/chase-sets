import {
  getEventCommitMetadata,
  recordCommittedEvents,
  runWithEventCommitMetadata,
} from "@chase-sets/event-core/consistency";

/**
 * Runs work in a transaction or savepoint of `keep` and tells the request about the work's events only once `keep` has
 * kept them. A client waits for the events an answer names, and work that was rolled back stored none.
 */
export async function recordEventsOnceKept<Scope extends unknown[], T>(
  keep: <Kept>(work: (...scope: Scope) => Promise<Kept>) => Promise<Kept>,
  work: (...scope: Scope) => Promise<T>,
): Promise<T> {
  const { result, events } = await keep((...scope) =>
    runWithEventCommitMetadata(async () => {
      const result = await work(...scope);
      return { result, events: getEventCommitMetadata().committedEvents };
    }),
  );
  recordCommittedEvents(events);
  return result;
}
