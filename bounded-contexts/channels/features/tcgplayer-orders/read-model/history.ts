import { randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { ConnectorPairingError } from "../../connector-feed/domain/contracts";
import { completeReadWindow } from "../../connector-feed/read-model/dispatch-window";
import {
  historyPageSize,
  historyReadAnswered,
  type HistoricalOrder,
  type HistoryResult,
  type HistoryWork,
} from "../domain/history";
import { absorbHistoricalOrder, lockSaleAbsorption, readSaleAbsorption } from "./absorption";
import { handOverOrder } from "./handover";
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
  lease: string | null;
  rescan_at: Date | null;
  new_orders_due_at: Date | null;
  new_orders_offset: number;
  new_orders_requested: boolean;
  new_orders_read: boolean;
  asks_shipping: boolean;
};
const leaseMs = 90_000;
// Every order is listed again an hour after a pass ends. The few waiting to ship are listed far more
// often, and their details are read first, so a sale never waits for a long import or the next pass.
const rescanMs = 3_600_000;
const newOrdersMs = 300_000;
// TCGplayer lists three months of orders. One that sold here and has not ended is asked for by number
// once it leaves that list: once a day, a few in each pass, for about a month longer.
const followedAgainMs = 86_400_000;
const followedForMs = 120 * 86_400_000;
const followedPerPass = 25;
/** The roster row `m` is of an order whose sale is recorded here ($3 is the account, $4 the oldest sale). */
const followed = `EXISTS (
  SELECT 1 FROM channel_order_history AS h WHERE h.account_id=$3 AND h.order_number=m.order_number AND h.sold_at>$4
    AND h.facts->>'status' NOT IN ('cancelled','delivered','completed')
    AND EXISTS (SELECT 1 FROM channel_order_observations AS o
      WHERE o.account_id=$3 AND o.connection_id=$1 AND o.order_reference=h.order_number))`;
/** A finished pass: its roster is read and nothing is being listed until the next one. */
function idle(scan: Scan) {
  return !scan.listing && scan.total === null;
}
// Listing pages overlap a little, because orders move between pages while they are read.
function nextOffset(offset: number, size: number) {
  return offset + Math.max(1, size - Math.min(5, Math.floor(size / 2)));
}

// All claim and settlement calls run under the existing pairing lock. A missed
// response leaves both the lease and the shared provider cooldown intact.
export async function claimHistory(
  db: PgQueryable,
  scope: Scope,
  permission: "required" | "granted",
  now: Date,
  connector: Readonly<{ newOrders?: boolean; shipping?: boolean }> = {},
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
       ON CONFLICT(connection_id) DO UPDATE SET status='permission',lease=NULL,due_at=$4,rescan_at=$4,last_attempt=$4,
         new_orders_read=false`,
        [connectionId, accountId, randomUUID(), now],
      );
    return null;
  }
  // An hour between passes does not delay new orders; an unanswered read does, until its lease ends.
  const listNewOrders =
    connector.newOrders === true &&
    scan !== undefined &&
    (scan.new_orders_due_at === null || scan.new_orders_due_at <= now) &&
    (scan.due_at <= now || (scan.lease === null && idle(scan)));
  if (scan && scan.due_at > now && !listNewOrders) return null;
  let restart = !scan;
  let orderNumber: string | null = null;
  if (scan && !listNewOrders) {
    const [next] = (
      await db.query<{ order_number: string }>(
        `SELECT order_number FROM channel_order_history_members
        WHERE connection_id=$1 AND scan_id=$2 AND NOT checked AND NOT missing AND (new_order OR NOT $3)
        ORDER BY new_order DESC,failures,order_number LIMIT 1`,
        [connectionId, scan.scan_id, scan.listing],
      )
    ).rows;
    if (next) orderNumber = next.order_number;
    // A lost list of new orders ends its lease early; the next pass still waits for its own time.
    else if (idle(scan) && scan.rescan_at !== null && scan.rescan_at > now) return null;
    else restart = !scan.listing;
  }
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
  // How an order ships is asked only while its sale is recorded here, so nothing else sends an address.
  const asksShipping =
    connector.shipping === true && ((await readSaleAbsorption(db, connectionId))?.absorbFrom ?? null) !== null;
  const scanId = restart ? randomUUID() : scan!.scan_id;
  const offset = restart ? 0 : scan!.page_offset;
  await db.query(
    `INSERT INTO channel_order_history_scans(connection_id,account_id,scan_id,lease,pairing_id,status,due_at,last_attempt,requested_order,asks_shipping)
     VALUES($1,$2,$3,$4,$5,'importing',$6,$7,$8,$15)
     ON CONFLICT(connection_id) DO UPDATE SET lease=$4,pairing_id=$5,due_at=$6,last_attempt=$7,
       status=CASE WHEN $12 THEN channel_order_history_scans.status ELSE 'importing' END,scan_id=$3,
       requested_order=$8,page_offset=$9,listing=$10,new_orders_requested=$13,asks_shipping=$15,
       new_orders_read=channel_order_history_scans.new_orders_read AND NOT $13 AND NOT ($11 AND EXISTS (
         -- A new pass forgets the roster of the last one, so an order on it that was never read ends the list.
         SELECT 1 FROM channel_order_history_members m WHERE m.connection_id=$1
           AND m.scan_id=channel_order_history_scans.scan_id AND m.new_order AND NOT m.checked)),
       new_orders_due_at=CASE WHEN $13 THEN $14 ELSE channel_order_history_scans.new_orders_due_at END,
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
      // A finished pass keeps its status while new orders are read into it.
      scan !== undefined && !restart && idle(scan),
      listNewOrders,
      // Set before the read, so a lost answer also waits its turn behind the rest of the import.
      new Date(now.getTime() + newOrdersMs),
      asksShipping,
    ],
  );
  // The extension stops before any order read when another seller is signed in.
  const binding = await readTcgplayerSellerBinding(db, connectionId);
  const seller = binding?.seller ?? null;
  if (listNewOrders)
    return { lease, expiresAt, scanId, offset: scan!.new_orders_offset, orderNumber: null, seller, newOrders: true };
  return {
    lease,
    expiresAt,
    scanId,
    offset,
    orderNumber,
    seller,
    ...(asksShipping && orderNumber !== null ? { shipping: true } : {}),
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
    !(await completeReadWindow(
      db,
      connectionId,
      pairingId,
      {
        reservationId: "history:" + lease,
        nonce: lease,
        cooldownMs: historyReadAnswered(reported) ? 0 : reported.kind === "unavailable" ? 60_000 : 10_000,
      },
      now,
    ))
  )
    throw new ConnectorPairingError("conflict");
  let { total, checked, page_offset: offset, listing } = scan;
  let { page_failures: pageFailures, page_gap: pageGap, last_list_total: lastTotal } = scan;
  let { new_orders_due_at: newOrdersDueAt, new_orders_offset: newOrdersOffset, rescan_at: rescanAt } = scan;
  let result = reported;
  // Market evidence shares this binding, which is the only stored copy of the seller.
  // Another signed-in seller is never imported.
  if (
    (result.kind === "page" || result.kind === "detail") &&
    (await bindTcgplayerSeller(db, scope, result.seller, now)) === "mismatch"
  )
    result = { kind: "wrong-seller" };
  let status: string = result.kind;
  const key = [connectionId, scan.scan_id];
  const followedKey = [...key, accountId, new Date(now.getTime() - followedForMs)];
  let advanced = false;
  // A list lasts until the next one is asked for. Nobody signed in, or someone else, ends it early.
  let newOrdersRead =
    scan.new_orders_read && ["page", "detail", "missing", "unreadable", "unavailable"].includes(result.kind);
  // TCGplayer answered the paired browser: the seller's last order read. Another signed-in seller
  // was refused above and is never a read of this seller's orders.
  const read = historyReadAnswered(result);
  if (scan.new_orders_requested && (result.kind === "unreadable" || result.kind === "unavailable")) {
    // The pass itself still reads these orders. This list waits its turn and never holds the pass up.
    advanced = true;
    newOrdersOffset = 0;
  } else if (scan.new_orders_requested && result.kind === "page") {
    advanced = true;
    const rows = new Map(result.references.map((ref, index) => [ref, result.signatures?.[index] ?? null]));
    // An order this pass already read stays read until its summary changes, the seller's switch asks
    // for it again or nobody asked yet how it ships. One still waiting is read before the rest.
    await db.query(
      `INSERT INTO channel_order_history_members AS m (connection_id,scan_id,order_number,signature,new_order)
       SELECT $1,$2,r.ref,r.sig,true FROM unnest($3::text[],$4::text[]) AS r(ref,sig)
       ON CONFLICT(connection_id,order_number) DO UPDATE SET
         scan_id=$2,signature=EXCLUDED.signature,new_order=true,missing=false,failures=0,
         checked=COALESCE(m.recorded_signature=EXCLUDED.signature,false) AND (m.shipping_read OR NOT $5)
       WHERE m.scan_id<>$2 OR (m.checked AND $5 AND NOT m.shipping_read) OR m.signature IS DISTINCT FROM EXCLUDED.signature
         OR (NOT m.checked AND NOT m.missing AND NOT m.new_order)
         OR (m.checked AND m.recorded_signature IS NULL AND EXCLUDED.signature IS NOT NULL)`,
      [...key, [...rows.keys()], [...rows.values()], scan.asks_shipping],
    );
    const size = result.references.length;
    const unread = newOrdersOffset + size < result.total;
    // Automatic sales were turned on while this list was read, so it starts again.
    const restarted = newOrdersDueAt === null;
    const more = !restarted && size > 0 && unread;
    newOrdersOffset = more ? nextOffset(newOrdersOffset, size) : 0;
    if (more) newOrdersDueAt = now;
    // An empty page before the end of the list shows nothing about the orders it left out.
    newOrdersRead = !restarted && !unread;
  } else if (result.kind === "page") {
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
    if (listing) offset = nextOffset(offset, size);
    if (!size && offset < result.total) pageGap = true;
  } else if (listing && !scan.requested_order && (result.kind === "unreadable" || result.kind === "unavailable")) {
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
    if (!requested || (result.kind === "detail" && result.order.orderNumber !== requested))
      throw new ConnectorPairingError("conflict");
    if (result.kind === "detail") {
      await recordHistory(db, accountId, result.order, now, scan.scan_id);
      // History is always kept. The connection's cutoff alone decides whether the detail also
      // becomes a sale observation, in this same transaction as its roster mark.
      await absorbHistoricalOrder(db, scope, result.order, now);
      if (scan.asks_shipping) {
        const [member] = (
          await db.query<{ shipping_read: boolean }>(
            `SELECT shipping_read FROM channel_order_history_members
             WHERE connection_id=$1 AND scan_id=$2 AND order_number=$3`,
            [...key, requested],
          )
        ).rows;
        await handOverOrder(db, scope, result, member?.shipping_read === true, now);
      }
    }
    await db.query(
      `UPDATE channel_order_history_members SET checked=$4,missing=NOT $4,
        recorded_signature=CASE WHEN $4 THEN signature ELSE NULL END,shipping_read=shipping_read OR $5,read_at=$6
       WHERE connection_id=$1 AND scan_id=$2 AND order_number=$3`,
      [...key, requested, result.kind === "detail", result.kind === "detail" && scan.asks_shipping, now],
    );
  } else if (result.kind === "unavailable" && scan.requested_order) {
    // Keep transient failures due, but let the remaining references go first.
    const [member] = (
      await db.query<{ missing: boolean }>(
        `UPDATE channel_order_history_members SET failures=failures+1,missing=failures>=2,read_at=$4,
       recorded_signature=CASE WHEN failures>=2 THEN NULL ELSE recorded_signature END
      WHERE connection_id=$1 AND scan_id=$2 AND order_number=$3 RETURNING missing`,
        [...key, scan.requested_order, now],
      )
    ).rows;
    advanced = member?.missing === true;
  }
  let dueAt = new Date(now.getTime() + 300_000);
  if (!advanced) {
    // Listing new orders waits out a sign-in or an outage like every other read.
    if (newOrdersDueAt === null || newOrdersDueAt < dueAt) newOrdersDueAt = dueAt;
  } else {
    status = "importing";
    dueAt = now;
    if (!listing) {
      // The list of this pass just ended without these orders. A pass with a gap keeps every older row.
      if (scan.listing && !pageGap)
        await db.query(
          `UPDATE channel_order_history_members SET scan_id=$2,checked=false,missing=false,failures=0,new_order=false
           WHERE connection_id=$1 AND order_number IN (
             SELECT m.order_number FROM channel_order_history_members AS m
             WHERE m.connection_id=$1 AND m.scan_id<>$2 AND (m.read_at IS NULL OR m.read_at<=$5) AND ${followed}
             ORDER BY m.read_at NULLS FIRST,m.order_number LIMIT $6)`,
          [...followedKey, new Date(now.getTime() - followedAgainMs), followedPerPass],
        );
      const [counts] = (
        await db.query<{ total: number; checked: number; missing: number }>(
          `SELECT count(*)::integer total,(count(*) FILTER(WHERE checked))::integer checked,
             (count(*) FILTER(WHERE missing))::integer missing
           FROM channel_order_history_members WHERE connection_id=$1 AND scan_id=$2`,
          key,
        )
      ).rows;
      const waiting = counts!.checked + counts!.missing < counts!.total;
      const finished = idle(scan);
      checked = counts!.checked;
      total = counts!.total;
      if (finished || !waiting) {
        // An empty work queue says nothing about orders omitted by a moving window.
        total = null;
        status = pageGap || counts!.missing ? "gaps" : "sampled";
        if (!finished || rescanAt === null) rescanAt = new Date(now.getTime() + rescanMs);
        if (!waiting) dueAt = rescanAt;
        if (!finished && !pageGap)
          await db.query(
            `DELETE FROM channel_order_history_members AS m WHERE m.connection_id=$1 AND m.scan_id<>$2 AND NOT ${followed}`,
            followedKey,
          );
      }
    }
  }
  await db.query(
    `UPDATE channel_order_history_scans SET lease=NULL,status=$2,due_at=$3,requested_order=NULL,total=$4,
     checked=$5,page_offset=$6,last_attempt=$7,listing=$8,page_failures=$9,page_gap=$10,last_list_total=$11,
     last_read_at=CASE WHEN $12 THEN $7 ELSE last_read_at END,
     rescan_at=$13,new_orders_due_at=$14,new_orders_offset=$15,new_orders_requested=false,
     new_orders_read=$16 WHERE connection_id=$1`,
    [
      connectionId,
      status,
      dueAt,
      total,
      checked,
      offset,
      now,
      listing,
      pageFailures,
      pageGap,
      lastTotal,
      read,
      rescanAt,
      newOrdersDueAt,
      newOrdersOffset,
      newOrdersRead,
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
  // Closure takes the same lock, so an import either ends before its history is deleted or is refused.
  if ((await lockTcgplayerSellerAccount(db, accountId)) === "closed") return null;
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
