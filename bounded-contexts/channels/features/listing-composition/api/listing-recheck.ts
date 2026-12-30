import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { reconciliationScopeStreamId, type ChannelListingCompositionServices } from "./runtime";

/** How long after the last check of all its listings a connection is checked again. */
const EVERY = "24 hours";
/** A check that recorded nothing for this long no longer keeps the next connection waiting. */
const STALLED_AFTER = "1 hour";

/** The check that was started, and how many connections were due, itself included. */
export type ChannelListingRecheck = Readonly<{ connectionId: string; due: number }>;
export type ChannelListingRecheckServices = ReturnType<typeof createChannelListingRecheck>;

/**
 * Composes every listing of every connection again, once a day, so that one whose change was missed
 * still reaches its channel. It only asks for the run a settings change asks for: a listing that comes
 * out as it is wanted already gets no event, so nothing is sent for it and one its channel refused
 * is not tried sooner.
 *
 * One connection at a time, and none while the last one's run is still under way: the desired-state
 * reaction works through runs and sellers' own changes in one line, and a run takes one place in it for each page.
 *
 * When a connection was last checked is read from the run's stream, because the table of runs can
 * be behind, and asking for a run that is still under way starts it over.
 */
export function createChannelListingRecheck(
  deps: Readonly<{
    db: PgQueryable;
    listingComposition: Pick<ChannelListingCompositionServices, "enqueueChannelListingDesiredStateBackfill">;
    enabled: boolean;
    context: (accountId: string) => EventStoreContext;
  }>,
) {
  return {
    enabled: deps.enabled,
    recheckNext: async (): Promise<ChannelListingRecheck | null> => {
      const connections = await deps.db.query<{ connection_id: string; account_id: string }>(
        `SELECT connection.connection_id,connection.account_id FROM channel_connections AS connection
         JOIN channels_connection_publication_settings AS settings ON settings.connection_id=connection.connection_id
         WHERE connection.status='active' ORDER BY connection.connection_id`,
      );
      if (connections.rows.length === 0) return null;
      const next = await deps.db.query<{ connection_id: string; account_id: string; due: number }>(
        `WITH checked AS (
           SELECT connection.connection_id,connection.account_id,last.event_type,last.recorded_at
           FROM unnest($1::text[],$2::text[],$3::text[]) AS connection(connection_id,account_id,stream_id)
           LEFT JOIN LATERAL (SELECT event_type,recorded_at FROM event_store_events
             WHERE stream_id=connection.stream_id ORDER BY stream_version DESC LIMIT 1) AS last ON true)
         SELECT connection_id,account_id,count(*) OVER ()::integer AS due FROM checked
         WHERE (recorded_at IS NULL OR recorded_at<now()-$4::interval)
           AND NOT EXISTS (SELECT 1 FROM checked AS running WHERE running.recorded_at>now()-$5::interval
             AND running.event_type<>'channels.channel-listing-reconciliation.run-settled')
         ORDER BY recorded_at NULLS FIRST,connection_id LIMIT 1`,
        [
          connections.rows.map((row) => row.connection_id),
          connections.rows.map((row) => row.account_id),
          connections.rows.map(({ connection_id: connectionId }) =>
            reconciliationScopeStreamId({ connectionId, scope: "connection", scopeKey: connectionId }),
          ),
          EVERY,
          STALLED_AFTER,
        ],
      );
      const row = next.rows[0];
      if (!row) return null;
      const result = await deps.listingComposition.enqueueChannelListingDesiredStateBackfill(
        { connectionId: row.connection_id },
        deps.context(row.account_id),
      );
      // Someone else asked for the same run at this moment. The next pass looks again.
      return result.kind === "refused" ? null : { connectionId: row.connection_id, due: row.due };
    },
  };
}
