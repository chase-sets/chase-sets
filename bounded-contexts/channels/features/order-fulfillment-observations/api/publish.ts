import type { PgQueryable, PostgresEventStore } from "@chase-sets/event-core-postgres";
import type {
  ChannelOrderFulfillmentAcceptedPayload,
  ChannelOrderFulfillmentStatusChangedPayload,
} from "@chase-sets/event-core/public-event-payloads";
import { hashChannelDesiredState } from "../../listing-composition/domain/canonical";

/** Tells Fulfillment about one channel order, together with the rows that say so. */
export async function publishOrderFulfillment(
  db: PgQueryable,
  store: Pick<PostgresEventStore, "appendToStreamInTransaction">,
  event:
    | Readonly<{
        eventType: "channels.order-fulfillment-observation.accepted";
        payload: ChannelOrderFulfillmentAcceptedPayload;
      }>
    | Readonly<{
        eventType: "channels.order-fulfillment-observation.status-changed";
        payload: ChannelOrderFulfillmentStatusChangedPayload;
      }>,
) {
  const { accountId, connectionId, providerKey, externalOrderReference } = event.payload;
  const identity = { accountId, connectionId, providerKey, externalOrderReference };
  await store.appendToStreamInTransaction(db, {
    streamId: `channels.order-fulfillment-${hashChannelDesiredState(identity)}`,
    expectedVersion: "any",
    wakeSourceContextName: "channels",
    events: [event],
    context: {
      tenantId: "tnt_channels_worker",
      audit: { performedByUserId: "usr_channels_worker", forAccountId: accountId as never },
    },
  });
}
