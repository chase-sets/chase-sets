import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** Which accounts Identity has closed. Identity owns it; the composition root binds it here. */
export type ClosedAccountsPort = Readonly<{ listClosedAccountIds: () => Promise<readonly string[]> }>;

export type ClosedAccountBalanceRow = Readonly<{
  account_id: string;
  currency_code: string;
  available_balance_amount: string;
  pending_balance_amount: string;
  prepaid_balance_amount: string;
  updated_at: string | null;
}>;

export type ClosedAccountBalances = (
  params: Readonly<{ limit: number }>,
) => Promise<Readonly<{ items: readonly ClosedAccountBalanceRow[]; total: number }>>;

/**
 * Closed accounts whose wallet still holds or owes money, the longest unchanged first. Nobody can
 * sign in to a closed account, so an operator has to settle what is left. One whose amounts add up to
 * zero is settled: money added by card that went back to the card outside Payments stays in its lot,
 * and the operator's debit Wallet Adjustment for it stands against that.
 */
export function createClosedAccountBalances(db: PgQueryable, accounts: ClosedAccountsPort): ClosedAccountBalances {
  return async ({ limit }) => {
    const closed = await accounts.listClosedAccountIds();
    const result = await db.query<ClosedAccountBalanceRow & { total: string }>(
      `SELECT account_id,
              currency_code,
              available_balance_amount::text AS available_balance_amount,
              pending_balance_amount::text AS pending_balance_amount,
              prepaid_balance_amount::text AS prepaid_balance_amount,
              updated_at,
              COUNT(*) OVER ()::text AS total
       FROM settlement_wallet_pages
       WHERE account_id = ANY($1::text[])
         AND available_balance_amount + pending_balance_amount + prepaid_balance_amount <> 0
       ORDER BY updated_at ASC NULLS FIRST, account_id ASC
       LIMIT $2`,
      [closed, limit],
    );
    return {
      items: result.rows.map(({ total: _total, ...row }) => row),
      total: Number(result.rows[0]?.total ?? 0),
    };
  };
}
