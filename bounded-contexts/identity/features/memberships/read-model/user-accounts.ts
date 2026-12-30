import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** Every account a person belongs to, whichever one they are signed in to. A revoked membership is none. */
export function createIdentityUserAccountsReader(db: PgQueryable) {
  return {
    async listAccountIdsForUser(userId: string): Promise<readonly string[]> {
      const result = await db.query<{ account_id: string }>(
        `SELECT DISTINCT account_id
         FROM identity_user_memberships
         WHERE user_id = $1 AND status <> 'revoked'
         ORDER BY account_id`,
        [userId],
      );
      return result.rows.map((row) => row.account_id);
    },
  };
}
