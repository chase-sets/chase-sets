import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** How many closed accounts are read from Identity, and looked up here, at a time. */
export const CLOSED_ACCOUNTS_PER_READ = 1000;

/**
 * Which accounts Identity has closed, in account order: at most `limit` of them after `after`, or
 * from the first one. Identity owns it; the composition root binds it here.
 */
export type ClosedAccountsPort = Readonly<{
  listClosedAccountIds: (page: Readonly<{ after: string | null; limit: number }>) => Promise<readonly string[]>;
}>;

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

type ListedRow = ClosedAccountBalanceRow & Readonly<{ cancels_out: boolean; total: string }>;

/**
 * Closed accounts with any money left in their wallet, held or owed. Nobody can sign in to a closed
 * account, so an operator has to settle what is left. Each amount counts by itself: 10.00 owed next
 * to 10.00 pending is not an empty wallet. Accounts whose amounts add up to zero come last, because
 * that is also how a settled one can look: money added by card that went back to the card outside
 * Payments stays in its lot, with the operator's debit Wallet Adjustment against it. Within each
 * group the longest unchanged come first. `total` counts them all, whatever `limit` leaves out.
 */
export function createClosedAccountBalances(db: PgQueryable, accounts: ClosedAccountsPort): ClosedAccountBalances {
  return async ({ limit }) => {
    let listed: readonly ListedRow[] = [];
    let total = 0;
    let after: string | null = null;
    for (;;) {
      const closed = await accounts.listClosedAccountIds({ after, limit: CLOSED_ACCOUNTS_PER_READ });
      if (closed.length > 0) {
        const { rows } = await db.query<ListedRow>(
          `SELECT account_id,
                  currency_code,
                  available_balance_amount::text AS available_balance_amount,
                  pending_balance_amount::text AS pending_balance_amount,
                  prepaid_balance_amount::text AS prepaid_balance_amount,
                  updated_at,
                  available_balance_amount + pending_balance_amount + prepaid_balance_amount = 0 AS cancels_out,
                  COUNT(*) OVER ()::text AS total
           FROM settlement_wallet_pages
           WHERE account_id = ANY($1::text[])
             AND (available_balance_amount <> 0 OR pending_balance_amount <> 0 OR prepaid_balance_amount <> 0)
           ORDER BY cancels_out ASC, updated_at ASC NULLS FIRST, account_id ASC
           LIMIT $2`,
          [closed, limit],
        );
        total += Number(rows[0]?.total ?? 0);
        listed = [...listed, ...rows].sort(inListOrder).slice(0, limit);
      }
      if (closed.length < CLOSED_ACCOUNTS_PER_READ) break;
      after = closed.at(-1)!;
    }
    return { items: listed.map(({ cancels_out: _cancelsOut, total: _total, ...row }) => row), total };
  };
}

/** The query's own order, for rows that come from different pages. */
function inListOrder(left: ListedRow, right: ListedRow): number {
  const changed = (row: ListedRow) => (row.updated_at === null ? -Infinity : new Date(row.updated_at).getTime());
  if (left.cancels_out !== right.cancels_out) return left.cancels_out ? 1 : -1;
  if (changed(left) !== changed(right)) return changed(left) < changed(right) ? -1 : 1;
  return left.account_id < right.account_id ? -1 : 1;
}
