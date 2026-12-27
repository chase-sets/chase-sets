import { liveExportWantedSql } from "./unconfirmed-listings";

const lapsed = (table: string) => `SELECT 1 FROM ${table} WHERE status = 'in-flight' AND claimed_until <= now()`;
const ended = (table: string) =>
  `SELECT 1 FROM ${table} AS waiting JOIN channel_connections AS connection` +
  " ON connection.connection_id = waiting.connection_id AND connection.status = 'disconnected'" +
  " WHERE waiting.status = 'pending'";

/**
 * Finds a row while a pass of `channels.outbound-operations` may have something to do, so a worker that asks it first
 * can leave out the pass otherwise. It may find one where the pass then does nothing, for what only the pass reads: a
 * hold, a provider's limit, or how often a Live export is asked for. It must never miss one.
 */
export const outboundWorkWaitingSql = `SELECT 1 WHERE ${[
  // Claims whose time ran out.
  lapsed("channel_outbound_operations"),
  lapsed("channel_order_pull_operations"),
  lapsed("channel_live_export_operations"),
  lapsed("channel_tracking_writeback_operations"),
  "SELECT 1 FROM channel_ready_to_ship_canaries WHERE state IN ('armed', 'claimed') AND expires_at <= now()",
  // Work of connections that ended.
  ended("channel_outbound_operations"),
  ended("channel_tracking_writeback_operations"),
  // Changes this lane sends itself, or ends for want of a provider. Sellers' extensions take TCGplayer's.
  "SELECT 1 FROM channel_outbound_operations AS pending JOIN channel_connections AS connection" +
    " ON connection.connection_id = pending.connection_id AND connection.status = 'active'" +
    " AND connection.provider_key <> 'tcgplayer'" +
    " JOIN channel_outbound_lanes AS lane ON lane.connection_id = pending.connection_id" +
    " AND lane.channel_listing_id = pending.channel_listing_id AND lane.blocked_operation_id IS NULL" +
    " WHERE pending.status = 'pending' AND pending.next_attempt_at <= now()",
  // Live exports to ask for.
  "SELECT 1 FROM channel_connections AS connection JOIN channel_connector_pairings AS pairing" +
    " ON pairing.connection_id = connection.connection_id AND pairing.state = 'paired'" +
    " LEFT JOIN channel_live_export_schedules AS schedule ON schedule.connection_id = connection.connection_id" +
    " WHERE connection.status = 'active' AND connection.provider_key = 'tcgplayer'" +
    " AND (schedule.connection_id IS NULL OR schedule.next_due_at <= now()" +
    ` OR ${liveExportWantedSql("connection.connection_id", "now()")})` +
    " AND NOT EXISTS (SELECT 1 FROM channel_live_export_operations AS live" +
    " WHERE live.connection_id = connection.connection_id AND live.status IN ('pending', 'in-flight'))",
]
  .map((question) => `EXISTS (${question})`)
  .join(" OR ")}`;
