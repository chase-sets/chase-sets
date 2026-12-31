import type { PgQueryable } from "@chase-sets/event-core-postgres";

const ACCOUNT_HOLD_LIMIT = 100;

/** One reason to hold a sale's funds. `hold_version` changes whenever that reason does. */
export type SettlementSupportHoldRow = Readonly<{
  support_request_id: string;
  hold_version: number;
  order_id: string;
  buyer_account_id: string;
  seller_account_id: string;
  flow_type: string;
  status: string;
  resolution_type: string | null;
  active: boolean;
  opened_at: string;
  updated_at: string;
}>;

/** The holds that withhold an account's sales now, longest first, and how many there are in all. */
export async function listAccountSupportHolds(
  db: PgQueryable,
  accountId: string,
): Promise<Readonly<{ items: readonly SettlementSupportHoldRow[]; total: number }>> {
  const result = await db.query<SettlementSupportHoldRow & Readonly<{ total: number }>>(
    `SELECT hold.support_request_id,
            hold.last_stream_version AS hold_version,
            hold.order_id,
            hold.buyer_account_id,
            hold.seller_account_id,
            hold.flow_type,
            hold.status,
            hold.resolution_type,
            hold.active,
            hold.opened_at,
            hold.updated_at,
            (count(*) OVER ())::integer AS total
     FROM settlement_support_holds hold
     WHERE hold.seller_account_id = $1
       AND hold.active = TRUE
       AND NOT EXISTS (
         SELECT 1
         FROM settlement_support_hold_releases hold_release
         WHERE hold_release.support_request_id = hold.support_request_id
       )
       AND NOT EXISTS (
         SELECT 1
         FROM settlement_support_hold_operator_releases operator_release
         WHERE operator_release.support_request_id = hold.support_request_id
           AND operator_release.hold_stream_version = hold.last_stream_version
       )
     ORDER BY hold.opened_at ASC, hold.support_request_id ASC
     LIMIT $2`,
    [accountId, ACCOUNT_HOLD_LIMIT],
  );
  return {
    items: result.rows.map(({ total: _total, ...hold }) => hold),
    total: result.rows[0]?.total ?? 0,
  };
}

/** One hold by its id, and whether its own dispute or refund has already ended it. */
export async function getSupportHold(
  db: PgQueryable,
  supportRequestId: string,
): Promise<(SettlementSupportHoldRow & Readonly<{ released_automatically: boolean }>) | null> {
  const result = await db.query<SettlementSupportHoldRow & Readonly<{ released_automatically: boolean }>>(
    `SELECT hold.support_request_id,
            hold.last_stream_version AS hold_version,
            hold.order_id,
            hold.buyer_account_id,
            hold.seller_account_id,
            hold.flow_type,
            hold.status,
            hold.resolution_type,
            hold.active,
            hold.opened_at,
            hold.updated_at,
            EXISTS (
              SELECT 1
              FROM settlement_support_hold_releases hold_release
              WHERE hold_release.support_request_id = hold.support_request_id
            ) AS released_automatically
     FROM settlement_support_holds hold
     WHERE hold.support_request_id = $1`,
    [supportRequestId],
  );
  return result.rows[0] ?? null;
}
