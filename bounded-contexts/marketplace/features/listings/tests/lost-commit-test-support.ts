import { createEventStoreError, type EventStore } from "@chase-sets/event-core/event-store";
import { carryPgCommitOutcome, withPgTransaction } from "@chase-sets/event-core-postgres";

/** What the store throws when the answer to COMMIT was lost with the connection. It calls that a conflict. */
export async function lostCommitAnswer() {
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
  return carryPgCommitOutcome(
    lost,
    createEventStoreError("concurrency_conflict", "Retryable Postgres conflict.", { postgresCode: null }),
  );
}

/** A store that can lose the answer to its next append. What was sent is stored at once, or later by `arrive`. */
export function storeThatLosesAnswers(store: EventStore) {
  let next: "stored" | "under way" | null = null;
  let arrive = async () => {};
  const append = async <Result>(write: () => Promise<Result>): Promise<Result> => {
    const losing = next;
    next = null;
    if (!losing) return write();
    if (losing === "stored") await write();
    else arrive = async () => void (await write());
    throw await lostCommitAnswer();
  };
  return {
    eventStore: {
      ...store,
      appendToStream: (input) => append(() => store.appendToStream(input)),
      appendToStreams: (inputs) => append(() => store.appendToStreams!(inputs)),
    } satisfies EventStore as EventStore,
    loseNextAnswer: (change: "stored" | "under way") => void (next = change),
    arrive: () => arrive(),
  };
}
