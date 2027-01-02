/** A promotion as earlier releases stored it: the keys, each candidate event, the plan and the Item one after another. */
import type { EventStore } from "@chase-sets/event-core/event-store";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { CatalogRuntimeDeps } from "../../../support/authoring-support/runtime-support";
import type { CatalogServices } from "../../../support/authoring-support/services";
import { createCatalogIntegrationRolloutControlPolicyFromEnv } from "../api/governance/catalog-integration-rollout-controls";
import {
  createPostgresPromotionTargetExclusion,
  type PromotionTargetSession,
} from "../api/promotion/promotion-target-exclusion";
import { createSourceObservationRuntime } from "../api/runtime";

/** Binds the target's keys before anything else is stored, as earlier releases did when they acquired it. */
export async function reserveKeys(session: PromotionTargetSession, context: EventStoreContext) {
  const streamId = `catalog.item-${session.targetId}`;
  const expectedVersion = session.evidence.histories.get(streamId)?.at(-1)?.streamVersion ?? 0;
  await session.append({ streamId, expectedVersion, context, events: [] });
  return session;
}

/**
 * A session that stores in separate appends what `applyPlan` stores in one, so that a test can stop a worker between
 * two of them and leave a candidate or an Item as an earlier release could.
 */
export function stepwisePromotionSession(
  session: PromotionTargetSession,
  eventStore: Pick<EventStore, "appendToStream">,
  stopsWhenBound = false,
): PromotionTargetSession {
  return {
    ...session,
    async applyPlan(plan, context, keeper) {
      let expectedVersion = keeper?.expectedVersion as number;
      const keep = async (events: NonNullable<typeof keeper>["events"]) => {
        for (const event of events)
          await eventStore.appendToStream({ ...keeper!, expectedVersion: expectedVersion++, events: [event] });
      };
      const kept = keeper?.events ?? [];
      await keep(kept.slice(0, -1));
      const remaining = plan.commands.slice(await session.preparePlan(plan));
      if (stopsWhenBound) throw new Error("synthetic-promotion-crash");
      if (remaining.length > 0) await session.applyCommands(remaining, context);
      await keep(kept.slice(-1));
    },
  };
}

/**
 * The Source Observation services of an earlier release, which promote in those separate appends. One that stops when
 * the plan is bound leaves the Item unwritten.
 */
export function earlierSourceObservations(
  pool: PgTransactionalPool,
  services: CatalogServices,
  assetStorage?: CatalogRuntimeDeps["assetStorage"],
  stopsWhenBound = false,
) {
  const eventStore = createPostgresEventStore({ pool });
  const exclusion = createPostgresPromotionTargetExclusion({ pool, eventStore });
  return createSourceObservationRuntime(
    {
      db: pool,
      eventStore,
      checkpointStore: createPostgresProjectionStore({ db: pool }),
      assetStorage,
      promotionTargetExclusion: {
        ...exclusion,
        acquire: async (request) =>
          stepwisePromotionSession(
            await reserveKeys(await exclusion.acquire(request), request.context),
            eventStore,
            stopsWhenBound,
          ),
      },
    } as CatalogRuntimeDeps,
    services.items,
    services.referenceData,
    services.providerIntegrationProfiles,
    createCatalogIntegrationRolloutControlPolicyFromEnv({}),
    undefined,
    { catalogAliasCommandHandler: services.catalogAliases.catalogAliasCommandHandler },
  );
}
