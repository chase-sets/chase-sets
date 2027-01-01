import { outboundWorkWaitingSql } from "@chase-sets/channels/server";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const ANSWER_LIMIT_MS = 5_000;
/** How long the lanes stay idle while the answer is no, so a pass is never left out for good. */
const LONGEST_REST_MS = 15_000;

/**
 * Reads whether the lanes that send sellers' listing changes are due: while a change waits, and otherwise once in a
 * while. A read that takes longer than its limit fails, and the next one waits for it instead of taking another
 * connection. `onUnread` hears of a failure once for each time they begin.
 */
export function createDueListingSendersRead(
  channels: PgQueryable,
  lanes: readonly string[],
  onUnread: (error: unknown) => void,
) {
  let asking: Promise<boolean> | undefined;
  let unread = false;
  let dueAt = 0;
  const changeWaits = async () => {
    asking ??= channels
      .query(outboundWorkWaitingSql)
      .then(({ rows }) => rows.length > 0)
      .finally(() => (asking = undefined));
    let limit: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      limit = setTimeout(
        () => reject(new Error("Whether a listing change waits was not read in time.")),
        ANSWER_LIMIT_MS,
      );
      limit.unref?.();
    });
    return Promise.race([asking, late]).finally(() => clearTimeout(limit));
  };
  return async (): Promise<readonly string[]> => {
    try {
      const waits = await changeWaits();
      unread = false;
      if (!waits && Date.now() < dueAt) return [];
    } catch (error) {
      if (!unread) onUnread(error);
      unread = true;
    }
    dueAt = Date.now() + LONGEST_REST_MS;
    return lanes;
  };
}
