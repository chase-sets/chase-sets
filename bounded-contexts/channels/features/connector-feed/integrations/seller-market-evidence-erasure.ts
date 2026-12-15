import { extractIdFromStreamId } from "@chase-sets/event-core";
import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { eraseAccountSellerMarketEvidence } from "../read-model/seller-market-evidence";

// Issue: https://github.com/chase-sets/chase-sets/issues/12496
/** A closed account keeps no market evidence requests, pseudonyms or TCGplayer seller binding, and gets none again. */
export function buildSellerMarketEvidenceErasureReactions(db: PgQueryable): ProjectorHandlerMap {
  return defineProjectorHandlers<Pick<ChaseSetsEventPayloads, "identity.account.closed">>({
    "identity.account.closed": async (event) => {
      await eraseAccountSellerMarketEvidence(
        db,
        extractIdFromStreamId(event.streamId, "identity.account-"),
        new Date(event.timing.recordedAt),
      );
    },
  });
}
