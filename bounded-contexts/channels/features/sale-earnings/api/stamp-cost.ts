import { readCompleteStream } from "@chase-sets/event-core/complete-stream";
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { tryMoneyToCents } from "@chase-sets/primitives/money";

const prefix = "channels.stamp-cost";
const setType = `${prefix}.set`;
/** Past this the seller typed something else: a stamp and an envelope for one letter never cost it. */
export const maxStampCostCents = 1_000;

/** An amount in cents, null for an empty answer, which stops counting letters, or undefined when it is neither. */
export function parseStampCost(amount: unknown): number | null | undefined {
  if (amount === null) return null;
  const cents = typeof amount === "string" ? tryMoneyToCents(amount) : null;
  return cents !== null && cents > 0n && cents <= maxStampCostCents ? Number(cents) : undefined;
}

/**
 * What a seller says one stamped letter costs them. Nothing here can check it, so it is only ever
 * used as their own estimate. There is one figure per account, and the last one saved stands.
 */
export function createStampCost(store: Pick<EventStore, "readStream" | "appendToStream">) {
  async function read(accountId: string): Promise<number | null> {
    const last = (await readCompleteStream(store, { streamId: `${prefix}-${accountId}` })).at(-1);
    if (!last) return null;
    const { cents } = last.payload;
    if (last.eventType === setType && last.forAccountId === accountId) {
      if (cents === null) return null;
      if (typeof cents === "number" && Number.isSafeInteger(cents) && cents > 0) return cents;
    }
    throw new Error("The stamped letter cost cannot be read.");
  }
  return {
    read,
    /** Saving the figure already in use writes nothing, so a repeated request is safe. */
    async save(context: EventStoreContext, cents: number | null): Promise<void> {
      const accountId = context.audit.forAccountId;
      if ((await read(accountId)) === cents) return;
      await store.appendToStream({
        streamId: `${prefix}-${accountId}`,
        expectedVersion: "any",
        wakeSourceContextName: "channels",
        context,
        events: [{ eventType: setType, payload: { cents } }],
      });
    },
  };
}
