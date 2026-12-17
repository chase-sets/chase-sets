import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { composeTurnaround, type TurnaroundFacts, type TurnaroundSummary } from "../domain/compose";
import { INVENTORY_TURNAROUND_PROJECTION, buildInventoryTurnaroundProjectionHandlers } from "../read-model/projection";
import { loadTurnaroundFacts } from "../read-model/queries";

export type TurnaroundServices = Readonly<{
  /** The seller's proceeds turnaround per currency, attributed from persisted facts on every read. */
  report: (accountId: string) => Promise<TurnaroundSummary>;
  projectors: readonly ProjectionHandlerSet[];
}>;

export function createTurnaroundRuntime(
  deps: Readonly<{ db: PgQueryable }>,
  load: (db: PgQueryable, accountId: string) => Promise<TurnaroundFacts> = loadTurnaroundFacts,
): TurnaroundServices {
  return {
    report: async (accountId) => composeTurnaround(accountId, await load(deps.db, accountId)),
    projectors: [
      createProjectionHandlerSet({
        projectionName: INVENTORY_TURNAROUND_PROJECTION,
        handlers: buildInventoryTurnaroundProjectionHandlers(deps.db),
      }),
    ],
  };
}
