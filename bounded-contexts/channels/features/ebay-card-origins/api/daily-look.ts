import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { discoverLegacyListings, postEbayJson, type EbayPost } from "../../ebay-connection/api/legacy-discovery";
import { readEbayMatchState } from "../../ebay-connection/api/listing-matches";
import { failed } from "../../ebay-connection/api/provider-answers";
import type { EbayConnectionServices } from "../../ebay-connection/api/runtime";
import { censusLimits, type CensusLimits } from "../../ebay-connection/domain/legacy-listings";
import { EbaySetupError } from "../../ebay-connection/domain/setup-material";
import {
  reserveListingCensus,
  settleListingCensus,
  spendListingCensusCall,
} from "../../ebay-connection/read-model/listing-census-budget";
import { readOriginListings } from "../domain/card-origin";
import { claimDailyLook, recordOriginReading, scannedToday } from "../read-model/store";

const readMs = 60_000;
/** One look a day, and a second try for a seller whose listings take many calls. */
const looksPerDay = 2;

/**
 * Looks once a day whether the eBay listings are still for sale that cards were added from and that Chase Sets does not
 * manage, for sellers who don't check them. It reads eBay's listing search alone: these listings were found there. It has
 * an allowance of its own and stops at half of what all sellers may ask for together, so their own checks go on.
 */
export function createDailyCardLook(deps: {
  db: PgTransactionalPool;
  ebayConnection: Pick<EbayConnectionServices, "environment" | "withSellerSetupCredential">;
  post?: EbayPost;
  censusLimits?: CensusLimits;
}) {
  const limits = deps.censusLimits ?? censusLimits;
  const allowance = {
    ...limits,
    sellerChecksPerDay: looksPerDay,
    appCallsPerDay: Math.floor(limits.appCallsPerDay / 2),
  };

  /** Looks for the seller who waits longest. False when nobody waits. */
  return async function lookAtCards(): Promise<boolean> {
    const { environment } = deps.ebayConnection;
    const look = environment ? await claimDailyLook(deps.db, environment) : null;
    if (!look) return false;
    let reservation: string | null = null;
    try {
      const before = await deps.ebayConnection.withSellerSetupCredential(look, async (db, envelope, material) => {
        const { scope, census } = await readEbayMatchState(look, db, envelope.rowId);
        if (!census) throw new EbaySetupError("read-only");
        const reserved = await reserveListingCensus(db, "cards:" + scope.bindingId, "review", allowance);
        if ("deferred" in reserved) throw new EbaySetupError("census-deferred");
        return {
          reservationId: reserved.reservationId,
          grant: { environment: envelope.environment, accessToken: material.accessToken },
        };
      });
      reservation = before.reservationId;
      const listings = await discoverLegacyListings(
        deps.post ?? postEbayJson,
        before.grant,
        AbortSignal.timeout(readMs),
        { save: async () => {}, spend: () => spendListingCensusCall(deps.db, before.reservationId) },
      );
      await deps.ebayConnection.withSellerSetupCredential(look, async (db, envelope) => {
        const { scope, head, streamId } = await readEbayMatchState(look, db, envelope.rowId);
        // A listing that eBay was asked to move may not be found anywhere for a moment. The scan goes on naming it
        // until the seller checks again, also when it has ended since, so only a scan from the last day is heeded.
        const moved = head?.payload.adopted ?? [];
        const open = head && moved.length && (await scannedToday(db, streamId, head.stream_version)) ? moved : [];
        const reading = readOriginListings([], { status: "complete", listings }, open);
        await recordOriginReading(db, scope.bindingId, reading, look.startedAt);
      });
    } catch (error) {
      console.warn("[channels] the daily look at cards from eBay did not finish", {
        connectionId: look.connectionId,
        reason: failed(error).reason,
      });
    } finally {
      if (reservation) await settleListingCensus(deps.db, reservation);
    }
    return true;
  };
}
