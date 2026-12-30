import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type { AppendToStreamInput, StoredEvent } from "@chase-sets/event-core/storage";
import type { AccountId, UserId } from "@chase-sets/primitives/typed-ids";
import type { WalletAdjustmentActivityWindow } from "../domain/wallet-adjustment-limits-policy";

/** What the target account and the requesting operator have already used of the window limits. */
export type WalletAdjustmentActivity = Readonly<{
  targetAccountActivity: WalletAdjustmentActivityWindow;
  operatorActivity: WalletAdjustmentActivityWindow;
}>;

/**
 * Stores a new Wallet Adjustment request if `checkLimits` accepts the activity counted for it. A
 * request that shares the account or the operator waits until this one is stored, and is then counted
 * with it. A throw from `checkLimits` stores nothing.
 */
export type WalletAdjustmentRequestCommit = (
  request: Readonly<{
    targetAccountId: AccountId;
    requestedBy: UserId;
    windowStart: string;
    append: AppendToStreamInput;
    checkLimits: (activity: WalletAdjustmentActivity) => void;
  }>,
) => Promise<readonly StoredEvent[]>;

const LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))";

/**
 * Counted from the stored events and not from the adjustment page, which follows them with a delay.
 * An adjustment uses its amount from its request until it is rejected, and after its posting until
 * the window has passed. A self-benefiting request can never be approved, so it uses none.
 */
const ACTIVITY_SQL = `
  WITH request AS (
    SELECT stream_id,
           payload->>'targetAccountId' = $1 AS on_account,
           payload->>'requestedBy' = $2 AS by_operator,
           (payload->>'amount')::numeric AS amount,
           (payload->>'requestedAt')::timestamptz >= $3::timestamptz AS in_window,
           (payload->>'selfBenefiting')::boolean AS self_benefiting
    FROM event_store_events
    WHERE event_type = 'settlement.wallet-adjustment.requested'
      AND (payload->>'targetAccountId' = $1 OR payload->>'requestedBy' = $2)
  ), counted AS (
    SELECT request.*,
           COALESCE(
             (SELECT bool_or((posted.payload->>'postedAt')::timestamptz >= $3::timestamptz)
              FROM event_store_events posted
              WHERE posted.stream_id = request.stream_id
                AND posted.event_type = 'settlement.wallet-adjustment.posted'),
             NOT self_benefiting AND NOT EXISTS (
               SELECT 1 FROM event_store_events rejected
               WHERE rejected.stream_id = request.stream_id
                 AND rejected.event_type = 'settlement.wallet-adjustment.rejected')
           ) AS uses_amount
    FROM request
  )
  SELECT COALESCE(SUM(amount) FILTER (WHERE on_account AND uses_amount), 0)::text AS account_amount,
         COUNT(*) FILTER (WHERE on_account AND in_window)::integer AS account_count,
         COALESCE(SUM(amount) FILTER (WHERE by_operator AND uses_amount), 0)::text AS operator_amount,
         COUNT(*) FILTER (WHERE by_operator AND in_window)::integer AS operator_count
  FROM counted`;

export function createWalletAdjustmentRequestCommit(
  deps: Readonly<{
    pool: PgTransactionalPool;
    eventStore: Pick<PostgresEventStore, "appendToStreamInTransaction">;
  }>,
): WalletAdjustmentRequestCommit {
  return ({ targetAccountId, requestedBy, windowStart, append, checkLimits }) =>
    withPgTransaction(
      deps.pool,
      async (db: PgQueryable) => {
        // Always the account first, so two requests can't each wait for the other's lock.
        await db.query(LOCK_SQL, [`settlement.wallet-adjustment-limits:account:${targetAccountId}`]);
        await db.query(LOCK_SQL, [`settlement.wallet-adjustment-limits:operator:${requestedBy}`]);
        const result = await db.query<{
          account_amount: string;
          account_count: number;
          operator_amount: string;
          operator_count: number;
        }>(ACTIVITY_SQL, [targetAccountId, requestedBy, windowStart]);
        const counted = result.rows[0]!;
        checkLimits({
          targetAccountActivity: { usedAmount: counted.account_amount, requestedCount: counted.account_count },
          operatorActivity: { usedAmount: counted.operator_amount, requestedCount: counted.operator_count },
        });
        return deps.eventStore.appendToStreamInTransaction(db, append);
      },
      // The count must see what a request that held the lock before this one stored.
      { isolationLevel: "read committed" },
    );
}
