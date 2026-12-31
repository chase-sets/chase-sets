import type { PgQueryable } from "@chase-sets/event-core-postgres";

// A sale normally reaches Inventory within seconds of its order being read. One that takes longer than this is shown
// to the seller instead, and no longer holds the other listings' changes.
const recordingMs = 600_000;

/**
 * Whether listing changes should wait for TCGplayer's own sales. An upload adds the difference to what is for sale on
 * TCGplayer, so a quantity worked out before a sale there was read could put the sold copy back on sale. While
 * automatic sales are on, no change may therefore raise a quantity while:
 *
 * 1. their list is due, or the connector was asked for it and has not answered yet;
 * 2. an order on that list has not been read;
 * 3. an order was read, and its sale is still being recorded.
 *
 * Lower quantities and prices go on. An order read TCGplayer refused or did not answer waits its turn, as it always
 * did, and ends this wait; `readRaiseHold` then holds the raises. The long first import and the hourly pass hold
 * nothing.
 * Issue: https://github.com/chase-sets/chase-sets/issues/12495
 */
export async function salesReadBeforeChanges(db: PgQueryable, connectionId: string, now: Date): Promise<boolean> {
  const { rows } = await db.query<{ waits: boolean }>(
    `SELECT (
         s.connection_id IS NULL
         OR ((s.new_orders_due_at IS NULL OR s.new_orders_due_at<=$2)
           AND (s.due_at<=$2 OR (s.lease IS NULL AND NOT s.listing AND s.total IS NULL)))
         OR (s.new_orders_requested AND (s.new_orders_due_at IS NULL OR s.new_orders_due_at>$2))
         OR (s.status NOT IN ('sign-in','wrong-seller','permission') AND EXISTS (
           SELECT 1 FROM channel_order_history_members m
           WHERE m.connection_id=s.connection_id AND m.scan_id=s.scan_id AND m.new_order AND NOT m.checked AND NOT m.missing))
         OR EXISTS (
           SELECT 1 FROM channel_order_observations o
           WHERE o.connection_id=a.connection_id AND o.state IN ('pending','processing') AND o.received_at>$3)
       ) AS waits
     FROM channel_order_absorption a
     LEFT JOIN channel_order_history_scans s ON s.connection_id=a.connection_id AND s.account_id=a.account_id
     WHERE a.connection_id=$1 AND a.absorb_from IS NOT NULL`,
    [connectionId, now, new Date(now.getTime() - recordingMs)],
  );
  return rows[0]?.waits === true;
}

/**
 * Whether `claimHistory` would now list the new orders or read one of them, for a connector that can.
 * The rest of an import and the hourly pass can wait for other reads; these can't.
 */
export async function newOrderReadDue(
  db: PgQueryable,
  scope: Readonly<{ connectionId: string; accountId: string }>,
  now: Date,
): Promise<boolean> {
  const { rows } = await db.query<{ new_order: boolean }>(
    `SELECT s.connection_id IS NULL
         OR ((s.new_orders_due_at IS NULL OR s.new_orders_due_at<=$3)
           AND (s.due_at<=$3 OR (s.lease IS NULL AND NOT s.listing AND s.total IS NULL)))
         OR (s.due_at<=$3 AND EXISTS (
           SELECT 1 FROM channel_order_history_members m
           WHERE m.connection_id=s.connection_id AND m.scan_id=s.scan_id AND m.new_order AND NOT m.checked AND NOT m.missing))
       AS new_order
     FROM (SELECT 1) AS one
     LEFT JOIN channel_order_history_scans s ON s.connection_id=$1 AND s.account_id=$2`,
    [scope.connectionId, scope.accountId, now],
  );
  return rows[0]?.new_order === true;
}
