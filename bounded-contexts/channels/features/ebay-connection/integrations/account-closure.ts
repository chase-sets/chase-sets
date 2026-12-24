import { extractIdFromStreamId } from "@chase-sets/event-core";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";

// Issue: https://github.com/chase-sets/chase-sets/issues/12589
/** A closed account keeps no eBay grant, seller identity or listing check, and cannot connect eBay again. */
export function buildEbayAccountClosureReactions(close: (accountId: string) => Promise<void>): ProjectorHandlerMap {
  return defineProjectorHandlers<Pick<ChaseSetsEventPayloads, "identity.account.closed">>({
    "identity.account.closed": async (event) => {
      await close(extractIdFromStreamId(event.streamId, "identity.account-"));
    },
  });
}
