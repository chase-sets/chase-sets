import { extractIdFromStreamId } from "@chase-sets/event-core";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";

// Issues: https://github.com/chase-sets/chase-sets/issues/12589 https://github.com/chase-sets/chase-sets/issues/13735
/** A closed account keeps no channel access and cannot connect a channel again. */
export function buildAccountClosureReactions(
  close: (accountId: string, closedAt: Date) => Promise<void>,
): ProjectorHandlerMap {
  return defineProjectorHandlers<Pick<ChaseSetsEventPayloads, "identity.account.closed">>({
    "identity.account.closed": async (event) => {
      await close(extractIdFromStreamId(event.streamId, "identity.account-"), new Date(event.timing.recordedAt));
    },
  });
}
