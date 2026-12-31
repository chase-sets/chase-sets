import { localProjectionCheckpointKey, projectionGroupRowsIncompleteSql } from "@chase-sets/bounded-context-runtime";
import type { PgQueryable } from "@chase-sets/event-core-postgres";

const membershipProjection = "identity-membership-projection";
export const membershipCheckpointKey = localProjectionCheckpointKey("identity", membershipProjection);

/**
 * Every account a person belongs to, whichever one they are signed in to. A revoked membership is none. It throws
 * while the rows can miss one of them: before their first replay, during a rebuild, after a crash emptied them, or
 * while one of the person's memberships is stopped at an event. One statement, so rows and state are read together.
 */
export function createIdentityUserAccountsReader(db: PgQueryable) {
  return {
    async listAccountIdsForUser(userId: string): Promise<readonly string[]> {
      const result = await db.query<{ account_ids: readonly string[]; accounts_unknown: boolean }>(
        `SELECT
           ARRAY(
             SELECT DISTINCT account_id
             FROM identity_user_memberships
             WHERE user_id = $1 AND status <> 'revoked'
             ORDER BY account_id
           ) AS account_ids,
           ${projectionGroupRowsIncompleteSql({ targetContextName: 2, projectionName: 3, checkpointKeys: 4 })}
           OR EXISTS (
             SELECT 1
             FROM event_projection_blocked_streams AS stopped
             JOIN event_store_events AS event ON event.stream_id = stopped.stream_id
             WHERE stopped.projection_key = ANY($4::text[])
               AND stopped.state IN ('blocked', 'retrying')
               AND event.event_type = 'identity.membership.granted'
               AND event.payload->>'userId' = $1
           ) AS accounts_unknown`,
        [userId, "identity", membershipProjection, [membershipCheckpointKey]],
      );
      const row = result.rows[0];
      if (!row || row.accounts_unknown) throw new Error("The person's memberships cannot be read completely now.");
      return row.account_ids;
    },
  };
}
