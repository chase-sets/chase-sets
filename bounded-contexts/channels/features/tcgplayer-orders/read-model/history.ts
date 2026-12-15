import { randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { ConnectorPairingError } from "../../connector-feed/domain/contracts";
import { changeDispatchWindow } from "../../connector-feed/read-model/dispatch-window";
import type { HistoricalOrder, HistoryResult, HistoryWork } from "../domain/history";

type Scope = { connectionId: string; accountId: string; pairingId: string };
type Scan = {
  scan_id: string;
  page_offset: number;
  pending: string[];
  checked: number;
  total: number | null;
  seller: string | null;
  status: string;
  due_at: Date;
};
const leaseMs = 90_000;

// All claim and settlement calls run under the existing pairing lock. A missed
// response leaves both the lease and the shared provider cooldown intact.
export async function claimHistory(
  db: PgQueryable,
  scope: Scope,
  permission: "required" | "granted",
  now: Date,
): Promise<HistoryWork | null> {
  const { connectionId, accountId, pairingId } = scope;
  const [scan] = (
    await db.query<Scan>(
      "SELECT * FROM channel_order_history_scans WHERE connection_id=$1 AND account_id=$2 FOR UPDATE",
      [connectionId, accountId],
    )
  ).rows;
  if (permission === "required") {
    if (scan?.status !== "permission")
      await db.query(
        `INSERT INTO channel_order_history_scans (connection_id,account_id,scan_id,status,due_at,last_attempt)
       VALUES ($1,$2,$3,'permission',$4,$4)
       ON CONFLICT(connection_id) DO UPDATE SET status='permission',lease=NULL,due_at=$4,last_attempt=$4`,
        [connectionId, accountId, randomUUID(), now],
      );
    return null;
  }
  if (scan && scan.due_at > now) return null;
  const lease = randomUUID();
  const expiresAt = now.getTime() + leaseMs;
  const window = await db.query(
    `INSERT INTO channel_connector_dispatch_windows(connection_id,pairing_id,reservation_id,nonce,cooldown_ms,not_before,completed)
     VALUES($1,$2,'history:'||$3::text,$3::uuid,10000,$4,false)
     ON CONFLICT(connection_id) DO UPDATE SET pairing_id=$2,reservation_id=EXCLUDED.reservation_id,
       nonce=EXCLUDED.nonce,cooldown_ms=10000,not_before=$4,completed=false
     WHERE channel_connector_dispatch_windows.not_before<=$5 RETURNING nonce`,
    [connectionId, pairingId, lease, new Date(expiresAt + 60_000), now],
  );
  if (!window.rows.length) return null;
  const restart =
    !scan ||
    scan.status === "observed" ||
    scan.status === "drift" ||
    (!scan.pending.length && scan.total !== null && scan.page_offset >= scan.total);
  await db.query(
    `INSERT INTO channel_order_history_scans(connection_id,account_id,scan_id,lease,pairing_id,status,due_at,last_attempt)
     VALUES($1,$2,$3,$4,$5,'importing',$6,$7)
     ON CONFLICT(connection_id) DO UPDATE SET lease=$4,pairing_id=$5,due_at=$6,last_attempt=$7,
       status='importing',scan_id=$3, page_offset=CASE WHEN $8 THEN 0 ELSE channel_order_history_scans.page_offset END,
       total=CASE WHEN $8 THEN NULL ELSE channel_order_history_scans.total END,
       checked=CASE WHEN $8 THEN 0 ELSE channel_order_history_scans.checked END,
       pending=CASE WHEN $8 THEN '{}'::text[] ELSE channel_order_history_scans.pending END`,
    [
      connectionId,
      accountId,
      restart ? randomUUID() : scan.scan_id,
      lease,
      pairingId,
      new Date(expiresAt),
      now,
      restart,
    ],
  );
  return {
    lease,
    expiresAt,
    offset: restart ? 0 : scan.page_offset,
    orderNumber: restart ? null : (scan.pending[0] ?? null),
    seller: scan?.seller ?? null,
  };
}

// Files fill gaps only. A stale upload cannot overwrite a newer provider
// observation. Replaying an identical observation advances coverage, not revision.
export async function recordHistory(
  db: PgQueryable,
  accountId: string,
  order: HistoricalOrder,
  now: Date,
  scanId: string | null,
) {
  const result = await db.query(
    `WITH saved AS (
       INSERT INTO channel_order_history AS h(account_id,order_number,sold_at,revision,source,facts,last_scan)
       VALUES ($1,$2,$3,1,$4,$5::jsonb,$6)
       ON CONFLICT(account_id,order_number) DO UPDATE SET
         sold_at=$3,revision=h.revision+(h.facts IS DISTINCT FROM EXCLUDED.facts OR h.source<>EXCLUDED.source)::integer,
         source=EXCLUDED.source,facts=EXCLUDED.facts,last_scan=$6
       WHERE EXCLUDED.source='connector'
       RETURNING account_id,order_number,revision,source,facts
     ) INSERT INTO channel_order_history_revisions (account_id,order_number,revision,source,facts,observed_at)
       SELECT account_id,order_number,revision,source,facts,$7 FROM saved ON CONFLICT DO NOTHING RETURNING revision`,
    [accountId, order.orderNumber, order.soldAt, scanId ? "connector" : "file", JSON.stringify(order), scanId, now],
  );
  return result.rows.length;
}

export async function settleHistory(db: PgQueryable, scope: Scope, lease: string, result: HistoryResult, now: Date) {
  const { connectionId, accountId, pairingId } = scope;
  const [scan] = (
    await db.query<Scan>(
      `SELECT * FROM channel_order_history_scans WHERE connection_id=$1 AND account_id=$2
     AND pairing_id=$3 AND lease=$4 AND due_at>$5 FOR UPDATE`,
      [connectionId, accountId, pairingId, lease, now],
    )
  ).rows;
  if (
    !scan ||
    !(await changeDispatchWindow(
      db,
      connectionId,
      pairingId,
      { phase: "complete", reservationId: "history:" + lease, nonce: lease },
      now,
    ))
  )
    throw new ConnectorPairingError("conflict");
  let { pending, total, checked, seller, page_offset: offset } = scan;
  let status: string = result.kind;
  let delay = 300_000;
  // A removed or unreadable detail must not starve the rest of the seller's
  // orders. Leave it out of checked so this pass cannot certify its coverage.
  if (result.kind === "unavailable" && pending.length) {
    pending = pending.slice(1);
    if (!pending.length && total !== null && offset >= total) status = "drift";
  }
  if (result.kind === "page" || result.kind === "detail") {
    if (seller !== null && result.seller !== seller) throw new ConnectorPairingError("conflict");
    seller = result.seller;
    if (result.kind === "page") {
      if (pending.length) throw new ConnectorPairingError("conflict");
      total = result.total;
      const read = await db.query<{ order_number: string }>(
        `SELECT order_number FROM channel_order_history WHERE account_id=$1 AND last_scan=$2 AND order_number=ANY($3::text[])`,
        [accountId, scan.scan_id, result.references],
      );
      const seen = new Set(read.rows.map((row) => row.order_number));
      pending = [...new Set(result.references)].filter((id) => !seen.has(id));
      offset += result.references.length;
      if (offset < total && result.references.length > 1) offset--;
    } else {
      if (!pending.length || pending[0] !== result.order.orderNumber) throw new ConnectorPairingError("conflict");
      await recordHistory(db, accountId, result.order, now, scan.scan_id);
      pending = pending.slice(1);
      checked++;
    }
    status = "importing";
    delay = 0;
    if (!pending.length && total !== null) {
      if (offset >= total && checked === total) {
        status = "observed";
        delay = 3_600_000;
      } else if (offset >= total || result.kind === "page") {
        status = "drift";
        delay = 300_000;
      }
    }
  }
  await db.query(
    `UPDATE channel_order_history_scans SET lease=NULL,status=$2,due_at=$3,pending=$4,total=$5,
     checked=$6,page_offset=$7,seller=$8,last_attempt=$9 WHERE connection_id=$1`,
    [connectionId, status, new Date(now.getTime() + delay), pending, total, checked, offset, seller, now],
  );
}
