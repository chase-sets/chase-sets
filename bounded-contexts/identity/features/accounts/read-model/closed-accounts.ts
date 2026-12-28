import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** Which accounts are closed, for Settlement's list of closed accounts whose Wallet is not empty. */
export function createIdentityClosedAccountsReader(db: PgQueryable) {
  return {
    async listClosedAccountIds(): Promise<readonly string[]> {
      const result = await db.query<{ account_id: string }>(
        "SELECT account_id FROM identity_accounts WHERE status = 'closed'",
      );
      return result.rows.map((row) => row.account_id);
    },
  };
}
