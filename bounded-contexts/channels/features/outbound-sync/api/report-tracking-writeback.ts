import type { PgQueryable, PostgresEventStore } from "@chase-sets/event-core-postgres";
import type { ChannelTrackingWriteBackReportedPayload } from "@chase-sets/event-core/public-event-payloads";
import type { EventStoreContext } from "@chase-sets/event-core/storage";

/** Tells Fulfillment how marking an order shipped on its channel ended. Each operation ends once. */
export async function reportTrackingWriteBack(
  eventStore: Pick<PostgresEventStore, "appendToStreamInTransaction">,
  db: PgQueryable,
  tenantId: string,
  payload: ChannelTrackingWriteBackReportedPayload,
) {
  await eventStore.appendToStreamInTransaction(db, {
    streamId: `channels.tracking-writeback-${payload.operationId}`,
    expectedVersion: "no_stream",
    wakeSourceContextName: "channels",
    context: {
      tenantId: tenantId as EventStoreContext["tenantId"],
      audit: {
        performedByUserId: "usr_channels_worker",
        forAccountId: payload.sellerAccountId as EventStoreContext["audit"]["forAccountId"],
      },
    },
    events: [{ eventType: "channels.tracking-writeback.reported", payload }],
  });
}
