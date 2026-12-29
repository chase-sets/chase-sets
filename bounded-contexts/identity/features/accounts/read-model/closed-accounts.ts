import type { PgQueryable } from "@chase-sets/event-core-postgres";

/**
 * Which accounts are closed, for Settlement's list of closed accounts whose Wallet is not empty.
 * One page in account order: at most `limit` accounts after `after`, or from the first one.
 */
export function createIdentityClosedAccountsReader(db: PgQueryable) {
  return {
    async listClosedAccountIds({
      after,
      limit,
    }: Readonly<{ after: string | null; limit: number }>): Promise<readonly string[]> {
      const result = await db.query<{ account_id: string }>(
        `SELECT account_id
         FROM identity_accounts
         WHERE status = 'closed' AND account_id > $1
         ORDER BY account_id
         LIMIT $2`,
        [after ?? "", limit],
      );
      return result.rows.map((row) => row.account_id);
    },
  };
}
