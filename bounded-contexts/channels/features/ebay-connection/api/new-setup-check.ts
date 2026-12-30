import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { censusLimits, type CensusLimits } from "../domain/legacy-listings";
import { listingCheck, mayCheckAgain } from "../read-model/listing-checks";
import type { SetupTarget } from "../read-model/setup-reconciliation-connection";
import { readEbayMatchState } from "./listing-matches";

/**
 * Starts the listing check a newly saved setup needs, when the seller had asked for one before: the last one was of
 * the setup they replaced. Part of the save, so there is one per saved setup or none.
 */
export async function checkNewSetup(
  target: SetupTarget,
  db: PgQueryable,
  envelope: Readonly<{ rowId: string; tokenGeneration: number }>,
  { tenantId, audit }: EventStoreContext,
  limits: CensusLimits = censusLimits,
) {
  const { scope, census, fence } = await readEbayMatchState(target, db, envelope.rowId, envelope.tokenGeneration);
  if (!(await mayCheckAgain(db, target, scope.bindingId))) return;
  // With no eBay calls left today nothing starts, and the seller is asked to check later.
  await listingCheck(
    db,
    target,
    scope.bindingId,
    fence,
    { action: { intent: "scan" }, context: { tenantId, audit } },
    census ? limits : null,
    true,
  );
}
