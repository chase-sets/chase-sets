import { createProjectionHandlerSet } from "@chase-sets/event-core/projector";
import { toTransportEvent } from "@chase-sets/event-core/transport";
import { withPgTransaction, type PgTransactionalPool, type PostgresEventStore } from "@chase-sets/event-core-postgres";
import { buildChannelObservationHandlers } from "../integrations/observations";
import { buildChannelRecordProjectionHandlers } from "../read-model/projection";
import type { ChannelPackagePlanPorts } from "./package-plan-ports";
import type { ChannelPickPorts } from "./pick-contract";
import { createChannelPickReader } from "../read-model/pick-orders";
import { createPickSession } from "./pick-session";

export function createChannelFulfillmentRuntime(
  pool: PgTransactionalPool,
  store: PostgresEventStore,
  ports?: Partial<ChannelPackagePlanPorts & ChannelPickPorts>,
) {
  const observationHandlers = buildChannelObservationHandlers(
    store,
    (input) =>
      withPgTransaction(pool, async (db) => {
        const stored = await store.appendToStreamInTransaction(db, input);
        // The stream is the private record. Never duplicate its addresses in the authority projection.
        const handlers = buildChannelRecordProjectionHandlers(db);
        for (const event of stored) await handlers[event.eventType]?.(toTransportEvent(event));
        return stored;
      }),
    ports,
  );
  const reader = createChannelPickReader(pool, store, ports ?? {});
  return {
    picks: { ...reader, session: createPickSession(pool, store, reader) },
    observationHandlers,
    projector: createProjectionHandlerSet({
      projectionName: "fulfillment-channel-record-projection",
      handlers: buildChannelRecordProjectionHandlers(pool),
    }),
  };
}
