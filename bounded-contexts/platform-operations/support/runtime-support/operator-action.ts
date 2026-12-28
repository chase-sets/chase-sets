import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { AppendToStreamInput, EventStoreContext, StoredEvent } from "@chase-sets/event-core/storage";
import { parseStrictTypedUlid, type TypedUlid } from "@chase-sets/primitives/typed-ids";

/** The header in which a page sends the id it made for an operator's action. */
export const OPERATOR_ACTION_ID_HEADER = "Idempotency-Key";

/**
 * The id a page gave an action, undefined when it gave none (a page drawn before it made ids), or
 * null when it is not an action's id.
 */
export function readOperatorActionId<Prefix extends string>(
  value: string | undefined,
  prefix: Prefix,
): TypedUlid<Prefix> | null | undefined {
  if (value === undefined) return undefined;
  try {
    return parseStrictTypedUlid(value, prefix);
  } catch {
    return null;
  }
}

const MAX_ATTEMPTS = 8;

/**
 * Records an operator's action, and only once for the id its page gave it. Sent again after a lost
 * answer, or twice at once, it answers the first record and appends nothing: the append requires the
 * stream version at which the id was not there yet, and a conflict looks for it again. Without an id
 * each request is an action of its own.
 */
export async function recordOperatorAction(
  eventStore: EventStore,
  input: Readonly<{
    streamId: string;
    actionId: string | undefined;
    newActionId: () => string;
    asked: Readonly<{ action: string; note: string | null; operatorUserId: string | null }>;
    /** Checks the action, does what comes before recording it, and returns its events, the action first. */
    prepare: (actionId: string) => Promise<AppendToStreamInput["events"]>;
    /** The refusal when the id already names another action. */
    reused: () => Error;
    context: EventStoreContext;
  }>,
): Promise<{ actionId: string; recordedAt: string }> {
  const { streamId, asked, context } = input;
  const append = async (
    actionId: string,
    expectedVersion: AppendToStreamInput["expectedVersion"],
    events: AppendToStreamInput["events"],
  ) => {
    const stored = await eventStore.appendToStream({
      streamId,
      wakeSourceContextName: "platform-operations",
      expectedVersion,
      events,
      context,
    });
    recordCommittedEvents(stored, "platform-operations");
    return { actionId, recordedAt: String(events[0]?.payload.recordedAt) };
  };

  if (input.actionId === undefined) {
    const actionId = input.newActionId();
    return append(actionId, "any", await input.prepare(actionId));
  }

  const { actionId } = input;
  let events: AppendToStreamInput["events"] | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const history: readonly StoredEvent[] = await readCompleteStream(eventStore, { streamId });
    const recorded = history.filter((event) => event.payload.actionId === actionId);
    const [first] = recorded;
    if (first) {
      const { action, note, operatorUserId, recordedAt } = first.payload;
      if (action !== asked.action || note !== asked.note || operatorUserId !== asked.operatorUserId) {
        throw input.reused();
      }
      // A repeat answers the first one's receipt, so a read after it waits for it too.
      recordCommittedEvents(recorded, "platform-operations");
      return { actionId, recordedAt: String(recordedAt) };
    }
    events ??= await input.prepare(actionId);
    try {
      return await append(actionId, history.at(-1)?.streamVersion ?? "no_stream", events);
    } catch (error) {
      if ((error as { code?: string }).code !== "concurrency_conflict") throw error;
    }
  }
  throw new Error("operator-action-conflict");
}
