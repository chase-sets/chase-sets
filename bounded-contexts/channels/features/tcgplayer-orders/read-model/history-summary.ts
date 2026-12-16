import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { HistoricalOrder } from "../domain/history";

type Status = { status: string; checked: number; total: number | null; last_attempt: Date | null };
const pageSize = 20;
function amount(value: number | null) {
  return value === null ? null : (value / 100).toFixed(2);
}
export function historicalRow(order: HistoricalOrder, revision: number) {
  const quantity = order.lines.reduce((count, line) => count + line.quantity, 0);
  const items = order.lines.reduce(
    (sum, line) => sum + BigInt(line.unitPriceAmount.replace(".", "")) * BigInt(line.quantity),
    0n,
  );
  return {
    orderNumber: order.orderNumber,
    soldAt: order.soldAt,
    status: order.status,
    quantity,
    revision,
    gross: amount(order.gross),
    fees: amount(order.fees),
    shipping: amount(order.shipping),
    refund: amount(order.refund),
    itemTotal: order.lines.length ? String(items / 100n) + "." + String(items % 100n).padStart(2, "0") : null,
  };
}
export function historyProgress(scan?: Status) {
  const { status = "not-connected", checked = 0, total = null, last_attempt: lastAttempt = null } = scan ?? {};
  const percent =
    total !== null && total > 0 && checked <= total && ["importing"].includes(status)
      ? Math.floor((100 * checked) / total)
      : null;
  return {
    status,
    checked,
    total,
    percent,
    lastAttempt: lastAttempt?.toISOString() ?? null,
    nextAction:
      status === "permission" ? "allow" : status === "sign-in" || status === "wrong-seller" ? "sign-in" : null,
  };
}
export async function historySummary(db: PgQueryable, accountId: string, offset: number) {
  const [scan] = (
    await db.query<Status>(
      `SELECT CASE WHEN c.status='paused' THEN 'paused'
       WHEN p.pairing_id IS NULL THEN 'unpaired'
       WHEN b.mismatch_at IS NOT NULL THEN 'wrong-seller'
       WHEN s.status IS NULL THEN 'waiting'
       WHEN s.status IN ('importing','sampled') AND (a.heartbeat_due_at IS NULL OR a.heartbeat_due_at < now()) THEN 'waiting'
       ELSE s.status END status,coalesce(s.checked,0) checked,s.total,s.last_attempt
     FROM channel_connections c LEFT JOIN channel_connector_pairings p ON p.connection_id=c.connection_id AND p.state='paired'
     LEFT JOIN channel_connector_liveness_authority a ON a.connection_id=c.connection_id AND a.live_pairing_id=p.pairing_id
     LEFT JOIN channel_order_history_scans s ON s.connection_id=c.connection_id AND s.account_id=c.account_id
     LEFT JOIN channel_tcgplayer_seller_bindings b ON b.connection_id=c.connection_id AND b.account_id=c.account_id
     WHERE c.provider_key='tcgplayer' AND c.account_id=$1 AND c.status IN ('active','paused')
     ORDER BY (c.status='active') DESC,(p.pairing_id IS NOT NULL) DESC,s.last_attempt DESC NULLS LAST,c.connection_id LIMIT 1`,
      [accountId],
    )
  ).rows;
  // Live observations always own the sale, regardless of arrival order or changed
  // facts. Preserve the revision evidence but never show a second sale.
  const visible = `FROM channel_order_history h WHERE h.account_id=$1 AND NOT EXISTS(
       SELECT 1 FROM channel_order_observations live
       WHERE live.account_id=h.account_id AND live.order_reference=h.order_number AND live.order_reference IS NOT NULL
     )`;
  const [summary] = (await db.query<{ count: string }>(`SELECT count(*) AS count ${visible}`, [accountId])).rows;
  const { rows } = await db.query<{ facts: HistoricalOrder; revision: number; source: string }>(
    `SELECT h.facts,h.revision,h.source ${visible} ORDER BY h.sold_at DESC,h.order_number LIMIT $2 OFFSET $3`,
    [accountId, pageSize + 1, offset],
  );
  return {
    history: historyProgress(scan),
    count: Number(summary!.count),
    items: rows.slice(0, pageSize).map((row) => ({ ...historicalRow(row.facts, row.revision), source: row.source })),
    next: rows.length > pageSize ? offset + pageSize : null,
    previous: offset > 0 ? Math.max(0, offset - pageSize) : null,
  };
}
