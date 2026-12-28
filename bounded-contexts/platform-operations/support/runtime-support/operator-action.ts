import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import { recordCommittedEvents } from "@chase-sets/event-core/consistency";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type {
  AppendToStreamInput,
  EventStoreContext,
  GlobalPosition,
  StoredEvent,
} from "@chase-sets/event-core/storage";
import { createId, parseStrictTypedUlid, type TypedUlid } from "@chase-sets/primitives/typed-ids";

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

/** The header in which a page names the latest action it showed: when it was recorded, or "none". */
export const OPERATOR_ACTION_SEEN_HEADER = "If-Match";

/**
 * When the latest action a page showed was recorded (before any time for a page that showed none),
 * undefined when the page named nothing (a page drawn before it did), or null when it names no time.
 */
export function readSeenAction(value: string | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  const seen = /^"(.*)"$/.exec(value)?.[1] ?? "";
  if (seen === "none") return Number.NEGATIVE_INFINITY;
  const at = /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d/.test(seen) ? Date.parse(seen) : Number.NaN;
  return Number.isNaN(at) ? null : at;
}

/** An action in its target's stream: when it was recorded, by its server's clock, and where it is. */
export type RecordedAction = Readonly<{ at: number; globalPosition: GlobalPosition }>;

function recordedActions(history: readonly StoredEvent[]): readonly RecordedAction[] {
  return history
    .filter((event) => event.eventType.endsWith(".action-recorded"))
    .map(({ payload, globalPosition }) => ({ at: Date.parse(String(payload.recordedAt)), globalPosition }));
}

/**
 * Records an operator's action, and only once for the id its page gave it. Sent again after a lost
 * answer, or twice at once, it answers the first record and appends nothing: the append requires the
 * stream version at which the id was not there yet, and a conflict looks for it again. Without an id
 * each request is an action of its own. An action from a page that had not shown the latest one is
 * refused, when the page says what it had shown.
 */
export async function recordOperatorAction(
  eventStore: EventStore,
  input: Readonly<{
    streamId: string;
    actionId: string | undefined;
    /** What the page had shown, as `readSeenAction` reads it. */
    seen: number | undefined;
    /**
     * Whether the target has an action that a page which showed the one recorded at `seen` did not show.
     * Each feature follows the way its own queue picks the latest of `actions`, which are in stream order.
     */
    hasUnseen: (actions: readonly RecordedAction[], seen: number) => boolean | Promise<boolean>;
    /** The prefix of the feature's action ids. */
    prefix: "raa" | "rca";
    asked: Readonly<{ action: string; note: string | null; operatorUserId: string | null }>;
    /** Checks the action, does what comes before recording it, and returns its events, the action first. */
    prepare: (actionId: string) => Promise<AppendToStreamInput["events"]>;
    /** Whether `prepare` changes something itself, so that the action is recorded once it has run. */
    prepareActs: boolean;
    /**
     * The refusal when the id is not one of the feature's, already names another action, or the page had
     * not shown the latest one.
     */
    refuse: (code: "invalid-request" | "action-id-reused" | "action-outdated") => Error;
    context: EventStoreContext;
  }>,
): Promise<{ actionId: string; recordedAt: string }> {
  const { streamId, asked, seen, context } = input;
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

  const given = readOperatorActionId(input.actionId, input.prefix);
  if (given === null) throw input.refuse("invalid-request");
  const actionId = given ?? createId(input.prefix);
  if (given === undefined && seen === undefined) {
    return append(actionId, "any", await input.prepare(actionId));
  }

  let events: AppendToStreamInput["events"] | undefined;
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const history: readonly StoredEvent[] = await readCompleteStream(eventStore, { streamId });
    const recorded = history.filter((event) => event.payload.actionId === actionId);
    const [first] = recorded;
    if (first) {
      const { action, note, operatorUserId, recordedAt } = first.payload;
      if (action !== asked.action || note !== asked.note || operatorUserId !== asked.operatorUserId) {
        throw input.refuse("action-id-reused");
      }
      // A repeat answers the first one's receipt, so a read after it waits for it too.
      recordCommittedEvents(recorded, "platform-operations");
      return { actionId, recordedAt: String(recordedAt) };
    }
    // Read from the stream each time, so an action recorded since `prepare` ran refuses this one too.
    const checksSeen = seen !== undefined && !(events && input.prepareActs);
    if (checksSeen && (await input.hasUnseen(recordedActions(history), seen))) {
      throw input.refuse("action-outdated");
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
