import { randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { ConnectorPairingError } from "../../connector-feed/domain/contracts";
import { changeDispatchWindow } from "../../connector-feed/read-model/dispatch-window";
import { historyPageSize, type HistoricalOrder, type HistoryResult, type HistoryWork } from "../domain/history";
import { absorbHistoricalOrder, lockSaleAbsorption } from "./absorption";
import { bindTcgplayerSeller, lockTcgplayerSellerAccount, readTcgplayerSellerBinding } from "./seller-binding";

type Scope = { connectionId: string; accountId: string; pairingId: string };
type Scan = {
  scan_id: string;
  page_offset: number;
  listing: boolean;
  page_failures: number;
  page_gap: boolean;
  last_list_total: number | null;
  requested_order: string | null;
  checked: number;
  total: number | null;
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
  let restart = !scan || (!scan.listing && scan.total === null);
  let orderNumber: string | null = null;
  if (scan && !restart && !scan.listing) {
    const [next] = (
      await db.query<{ order_number: string }>(
        `SELECT order_number FROM channel_order_history_members
        WHERE connection_id=$1 AND scan_id=$2 AND NOT checked AND NOT missing
        ORDER BY failures,order_number LIMIT 1`,
        [connectionId, scan.scan_id],
      )
    ).rows;
    if (!next) restart = true;
    else orderNumber = next.order_number;
  }
  const scanId = restart ? randomUUID() : scan!.scan_id;
  const offset = restart ? 0 : scan!.page_offset;
  await db.query(
    `INSERT INTO channel_order_history_scans(connection_id,account_id,scan_id,lease,pairing_id,status,due_at,last_attempt,requested_order)
     VALUES($1,$2,$3,$4,$5,'importing',$6,$7,$8)
     ON CONFLICT(connection_id) DO UPDATE SET lease=$4,pairing_id=$5,due_at=$6,last_attempt=$7,
       status='importing',scan_id=$3,requested_order=$8,page_offset=$9,listing=$10,
       total=CASE WHEN $10 THEN NULL ELSE channel_order_history_scans.total END,
       checked=CASE WHEN $10 THEN 0 ELSE channel_order_history_scans.checked END,
       page_failures=CASE WHEN $11 THEN 0 ELSE channel_order_history_scans.page_failures END,
       page_gap=CASE WHEN $11 THEN false ELSE channel_order_history_scans.page_gap END,
       last_list_total=CASE WHEN $11 THEN NULL ELSE channel_order_history_scans.last_list_total END`,
    [
      connectionId,
      accountId,
      scanId,
      lease,
      pairingId,
      new Date(expiresAt),
      now,
      orderNumber,
      offset,
      restart || scan!.listing,
      restart,
    ],
  );
  // The extension stops before any order read when another seller is signed in.
  const binding = await readTcgplayerSellerBinding(db, connectionId);
  return { lease, expiresAt, scanId, offset, orderNumber, seller: binding?.seller ?? null };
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
       SELECT $1,$2,$3::timestamptz,1,$4,$5::jsonb,$6::uuid
       WHERE $6::uuid IS NOT NULL OR NOT EXISTS (
         SELECT 1 FROM channel_order_observations WHERE account_id=$1 AND order_reference=$2
       )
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

export async function settleHistory(db: PgQueryable, scope: Scope, lease: string, reported: HistoryResult, now: Date) {
  const { connectionId, accountId, pairingId } = scope;
  // The cutoff lock comes first. A settlement that read the cutoff before the seller's switch
  // committed would otherwise mark a detail as read after the switch asked for it again, or
  // absorb it against the cutoff the switch replaced.
  await lockSaleAbsorption(db, connectionId);
  // The account's seller lock comes before the scan, as in every path that binds a seller, and a
  // closed account imports nothing and is never bound again.
  if ((await lockTcgplayerSellerAccount(db, accountId)) === "closed")
    throw new ConnectorPairingError("authorization-refused");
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
      {
        phase: "complete",
        reservationId: "history:" + lease,
        nonce: lease,
        cooldownMs: reported.kind === "unavailable" ? 60_000 : 10_000,
      },
      now,
    ))
  )
    throw new ConnectorPairingError("conflict");
  let { total, checked, page_offset: offset, listing } = scan;
  let { page_failures: pageFailures, page_gap: pageGap, last_list_total: lastTotal } = scan;
  let result = reported;
  // Market evidence shares this binding, which is the only stored copy of the seller.
  // Another signed-in seller is never imported.
  if (
    (result.kind === "page" || result.kind === "detail") &&
    (await bindTcgplayerSeller(db, scope, result.seller, now)) === "mismatch"
  )
    result = { kind: "wrong-seller" };
  let status: string = result.kind;
  let delay = 300_000;
  const key = [connectionId, scan.scan_id];
  let advanced = false;
  // TCGplayer answered the paired browser: the seller's last order read. Another signed-in seller
  // was refused above and is never a read of this seller's orders.
  const read = result.kind === "page" || result.kind === "detail" || result.kind === "missing";
  if (result.kind === "page") {
    advanced = true;
    pageFailures = 0;
    lastTotal = result.total;
    if (!listing || scan.requested_order) throw new ConnectorPairingError("conflict");
    // Freeze a roster before fetching any details. Offsets and totalOrders are
    // traversal hints, never coverage evidence. Overlaps are a union, not a count.
    // Orders that already recorded a sale stay on the roster: a changed summary, such as a
    // cancellation, is the only signal that their detail must be read again.
    const rows = new Map(result.references.map((ref, index) => [ref, result.signatures?.[index] ?? null]));
    await db.query(
      `INSERT INTO channel_order_history_members AS m (connection_id,scan_id,order_number,signature)
       SELECT $1,$2,r.ref,r.sig FROM unnest($3::text[],$4::text[]) AS r(ref,sig)
       ON CONFLICT(connection_id,order_number) DO UPDATE SET
         scan_id=$2,signature=EXCLUDED.signature,missing=false,failures=0,
         checked=COALESCE(m.recorded_signature=EXCLUDED.signature,false)`,
      [...key, [...rows.keys()], [...rows.values()]],
    );
    const size = result.references.length;
    listing = size > 0 && offset + size < result.total;
    if (listing) offset += Math.max(1, size - Math.min(5, Math.floor(size / 2)));
    if (!size && offset < result.total) pageGap = true;
  } else if (listing && (result.kind === "unreadable" || result.kind === "unavailable")) {
    pageFailures++;
    if (result.kind === "unreadable" || pageFailures >= 3) {
      pageGap = true;
      pageFailures = 0;
      offset += historyPageSize - 5;
      // We have no snapshot or cursor. Probe one more page when even the first
      // response was invalid, but never walk an unbounded run of bad pages.
      listing = offset < (lastTotal ?? historyPageSize);
      advanced = true;
    }
  } else if (result.kind === "detail" || result.kind === "missing" || result.kind === "unreadable") {
    advanced = true;
    const requested = scan.requested_order;
    if (listing || !requested || (result.kind === "detail" && result.order.orderNumber !== requested))
      throw new ConnectorPairingError("conflict");
    if (result.kind === "detail") {
      await recordHistory(db, accountId, result.order, now, scan.scan_id);
      // History is always kept. The connection's cutoff alone decides whether the detail also
      // becomes a sale observation, in this same transaction as its roster mark.
      await absorbHistoricalOrder(db, scope, result.order, now);
      checked++;
    }
    await db.query(
      `UPDATE channel_order_history_members SET checked=$4,missing=NOT $4,
        recorded_signature=CASE WHEN $4 THEN signature ELSE NULL END
       WHERE connection_id=$1 AND scan_id=$2 AND order_number=$3`,
      [...key, requested, result.kind === "detail"],
    );
  } else if (result.kind === "unavailable" && scan.requested_order) {
    // Keep transient failures due, but let the remaining references go first.
    const [member] = (
      await db.query<{ missing: boolean }>(
        `UPDATE channel_order_history_members SET failures=failures+1,missing=failures>=2,
       recorded_signature=CASE WHEN failures>=2 THEN NULL ELSE recorded_signature END
      WHERE connection_id=$1 AND scan_id=$2 AND order_number=$3 RETURNING missing`,
        [...key, scan.requested_order],
      )
    ).rows;
    advanced = member?.missing === true;
  }
  if (advanced) {
    status = "importing";
    delay = 0;
    if (!listing) {
      if (scan.listing) {
        const [counts] = (
          await db.query<{ total: number; checked: number }>(
            `SELECT count(*)::integer total,(count(*) FILTER(WHERE checked))::integer checked
           FROM channel_order_history_members WHERE connection_id=$1 AND scan_id=$2`,
            key,
          )
        ).rows;
        total = counts!.total;
        checked = counts!.checked;
      }
      const remaining = await db.query(
        `SELECT 1 FROM channel_order_history_members
        WHERE connection_id=$1 AND scan_id=$2 AND NOT checked AND NOT missing LIMIT 1`,
        key,
      );
      if (!remaining.rows.length) {
        status = !pageGap && checked === total ? "sampled" : "gaps";
        if (!pageGap)
          await db.query("DELETE FROM channel_order_history_members WHERE connection_id=$1 AND scan_id<>$2", key);
        // An empty work queue says nothing about orders omitted by a moving window.
        total = null;
        delay = 3_600_000;
      }
    }
  }
  await db.query(
    `UPDATE channel_order_history_scans SET lease=NULL,status=$2,due_at=$3,requested_order=NULL,total=$4,
     checked=$5,page_offset=$6,last_attempt=$7,listing=$8,page_failures=$9,page_gap=$10,last_list_total=$11,
     last_read_at=CASE WHEN $12 THEN $7 ELSE last_read_at END WHERE connection_id=$1`,
    [
      connectionId,
      status,
      new Date(now.getTime() + delay),
      total,
      checked,
      offset,
      now,
      listing,
      pageFailures,
      pageGap,
      lastTotal,
      read,
    ],
  );
}
export async function recordHistoryFile(
  db: PgQueryable,
  accountId: string,
  orders: readonly HistoricalOrder[],
  attempt: string,
  digest: string,
) {
  const created = await db.query(
    `INSERT INTO channel_order_history_files(account_id,attempt,digest)
       VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING attempt`,
    [accountId, attempt, digest],
  );
  if (!created.rows.length) {
    const [receipt] = (
      await db.query<{ inserted: number; digest: string }>(
        "SELECT inserted,digest FROM channel_order_history_files WHERE account_id=$1 AND attempt=$2",
        [accountId, attempt],
      )
    ).rows;
    return receipt?.digest === digest ? receipt.inserted : null;
  }
  let count = 0;
  const now = new Date();
  for (const order of orders) count += await recordHistory(db, accountId, order, now, null);
  await db.query("UPDATE channel_order_history_files SET inserted=$3 WHERE account_id=$1 AND attempt=$2", [
    accountId,
    attempt,
    count,
  ]);
  return count;
}
