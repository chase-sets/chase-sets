import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { channelConnectionEventCodec } from "../../connections/domain/codec";

export type SetupTarget = Readonly<{ connectionId: string; accountId: string }>;

export async function lockSetupConnection(db: PgQueryable, connectionId: string) {
  const stream = `channels.connection-${connectionId}`;
  const head = (
    await db.query<{ current_version: string }>(
      "SELECT current_version FROM event_store_streams WHERE stream_id=$1 FOR UPDATE",
      [stream],
    )
  ).rows[0];
  if (!head) return null;
  const {
    rows: [opened],
  } = await db.query<{
    event_type: string;
    payload: Parameters<typeof channelConnectionEventCodec.decode>[0]["payload"];
    tenant_id: EventStoreContext["tenantId"];
    for_account_id: EventStoreContext["audit"]["forAccountId"];
  }>(
    "SELECT event_type,payload,tenant_id,for_account_id FROM event_store_events WHERE stream_id=$1 AND stream_version=1",
    [stream],
  );
  if (!opened || opened.event_type !== "channels.connection.connected") return null;
  const event = channelConnectionEventCodec.decode({ eventType: opened.event_type, payload: opened.payload });
  if (
    event.type !== "channels.connection.connected" ||
    event.data.connectionId !== connectionId ||
    event.data.providerKey !== "ebay" ||
    event.data.environment !== "sandbox" ||
    event.data.accountId !== opened.for_account_id
  )
    return null;
  const {
    rows: [latest],
  } = await db.query<{ event_type: string }>(
    "SELECT event_type FROM event_store_events WHERE stream_id=$1 AND stream_version=$2",
    [stream, head.current_version],
  );
  if (!latest) return null;
  const context: EventStoreContext = {
    tenantId: opened.tenant_id,
    audit: { performedByUserId: "usr_system", forAccountId: opened.for_account_id },
  };
  return {
    stream,
    context,
    accountId: event.data.accountId,
    lifecycleEvent: latest.event_type,
    version: head.current_version,
  };
}

export async function readLatestSelectedGeneration(db: PgQueryable, connectionId: string) {
  // The producer commits exactly one selected event per selection stream version.
  const {
    rows: [head],
  } = await db.query<{ current_version: string }>(
    "SELECT current_version FROM event_store_streams WHERE stream_id=$1",
    [`channels.ebay-seller-setup-${connectionId}`],
  );
  return Number(head?.current_version ?? 0);
}

export async function readFirstSetupActivation(db: PgQueryable, stream: string) {
  return (
    (
      await db.query<{ occurred_at: Date }>(
        `SELECT occurred_at FROM event_store_events
      WHERE stream_id=$1 AND event_type='channels.connection.activated' ORDER BY stream_version LIMIT 1`,
        [stream],
      )
    ).rows[0]?.occurred_at ?? null
  );
}
