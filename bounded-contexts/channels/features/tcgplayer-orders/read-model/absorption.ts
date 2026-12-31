import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { canonicalJson } from "../../listing-composition/domain/canonical-json";
import { tcgplayerSellerPortalUrl } from "../../outbound-sync/domain/staged-hold";
import {
  absorbedSaleFacts,
  classifySaleAbsorption,
  composeAbsorbedOrder,
  saleAbsorptionCutoff,
} from "../domain/absorption";
import {
  historyAbsorptionPullId,
  type TcgplayerAutomaticSalesStatus,
  type TcgplayerOrderObservation,
  type TcgplayerSaleAbsorption,
  type TcgplayerSaleAbsorptionState,
} from "../domain/contracts";
import type { HistoricalOrder } from "../domain/history";
import { readOrdersToCheck } from "./orders-to-check";

// Issue: https://github.com/chase-sets/chase-sets/issues/8612
// Sales are absorbed from the order-history details the seller's connector already reads. The
// cutoff below decides which details may record a sale; the sale itself is recorded once per
// order, product and SKU by the order interpretation every other sale source uses.

type Instant = Date | string | null;
type AbsorptionRow = {
  absorb_from: Instant;
  interval_from: Instant;
  snapshot_captured_at: Instant;
  revision: string;
};
export type SaleAbsorptionChange =
  | Readonly<{ kind: "state"; state: TcgplayerSaleAbsorptionState }>
  | Readonly<{ kind: "connection-not-found" | "connection-not-active" }>;

function instant(value: Instant): string | null {
  return value === null ? null : new Date(value).toISOString();
}
function state(row: AbsorptionRow | undefined): TcgplayerSaleAbsorptionState {
  return {
    enabled: (row?.absorb_from ?? null) !== null,
    absorbFrom: instant(row?.absorb_from ?? null),
    snapshotCapturedAt: instant(row?.snapshot_captured_at ?? null),
    revision: Number(row?.revision ?? 0),
  };
}
async function readRow(db: PgQueryable, connectionId: string): Promise<AbsorptionRow | undefined> {
  return (
    await db.query<AbsorptionRow>(
      `SELECT absorb_from,interval_from,snapshot_captured_at,revision::text
       FROM channel_order_absorption WHERE connection_id=$1`,
      [connectionId],
    )
  ).rows[0];
}
async function readConnectionStatus(db: PgQueryable, accountId: string, connectionId: string) {
  return (
    await db.query<{ status: string }>(
      `SELECT status FROM channel_connections
       WHERE connection_id=$1 AND account_id=$2 AND provider_key='tcgplayer'`,
      [connectionId, accountId],
    )
  ).rows[0]?.status;
}

/**
 * Serializes a connection's cutoff with the order-history settlements that read it and mark its
 * roster. The switch and every settlement take it before any roster row, so a settlement either
 * commits before the switch looks for details to read again, or starts from the committed cutoff.
 * It is the only lock the switch waits on, and nothing takes it while the switch waits on a row.
 */
export async function lockSaleAbsorption(db: PgQueryable, connectionId: string): Promise<void> {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    JSON.stringify(["channels.order-absorption", connectionId]),
  ]);
}

/** Null until the seller has turned automatic sales on at least once for the connection. */
export async function readSaleAbsorption(
  db: PgQueryable,
  connectionId: string,
): Promise<TcgplayerSaleAbsorption | null> {
  const row = await readRow(db, connectionId);
  return row ? { absorbFrom: instant(row.absorb_from), intervalFrom: instant(row.interval_from) } : null;
}

type SalesReadingRow = {
  last_read_at: Instant;
  sign_in: "sign-in" | "wrong-seller" | null;
  open_gaps: number;
};

/**
 * The seller's automatic-sales switch with what its order reads show, or null when the account has
 * no such TCGplayer connection. Sign-in is asked for only while an active connection is paired,
 * since nothing reads a paused or unpaired one. Gaps count orders, not observations, and leave out
 * the orders the seller is asked to check or already answered.
 */
export async function readAutomaticSalesStatus(
  db: PgQueryable,
  scope: Readonly<{ accountId: string; connectionId: string }>,
): Promise<TcgplayerAutomaticSalesStatus | null> {
  const [reading] = (
    await db.query<SalesReadingRow>(
      `SELECT s.last_read_at,
         CASE WHEN c.status<>'active' OR NOT EXISTS (
             SELECT 1 FROM channel_connector_pairings p WHERE p.connection_id=c.connection_id AND p.state='paired'
           ) THEN NULL
           WHEN b.mismatch_at IS NOT NULL OR s.status='wrong-seller' THEN 'wrong-seller'
           WHEN s.status='sign-in' THEN 'sign-in' END AS sign_in,
         (SELECT count(DISTINCT coalesce(o.order_reference,o.provider_event_id))::integer
           FROM channel_order_observations o
           WHERE o.connection_id=c.connection_id AND o.account_id=c.account_id AND o.state='gap'
             AND NOT EXISTS (SELECT 1 FROM channel_order_attention a
               WHERE a.connection_id=o.connection_id AND a.order_reference=o.order_reference
                 AND (a.resolved_at IS NULL OR a.answer IS NOT NULL))) AS open_gaps
       FROM channel_connections c
       LEFT JOIN channel_order_history_scans s ON s.connection_id=c.connection_id AND s.account_id=c.account_id
       LEFT JOIN channel_tcgplayer_seller_bindings b ON b.connection_id=c.connection_id AND b.account_id=c.account_id
       WHERE c.connection_id=$1 AND c.account_id=$2 AND c.provider_key='tcgplayer'`,
      [scope.connectionId, scope.accountId],
    )
  ).rows;
  if (!reading) return null;
  return {
    ...state(await readRow(db, scope.connectionId)),
    lastReadAt: instant(reading.last_read_at),
    signIn: reading.sign_in,
    recoveryUrl: reading.sign_in === null ? null : tcgplayerSellerPortalUrl,
    openGaps: Number(reading.open_gaps),
    toCheck: await readOrdersToCheck(db, scope),
  };
}

/**
 * Turns automatic sales on or off inside the caller's transaction. Turning them on fixes the
 * cutoff once, at the later of the connection's newest attributed Live export capture and now;
 * repeating it keeps that cutoff, because moving it forward would skip the sales in between.
 * It also marks the details already read from the snapshot interval on for one more read, and has the orders
 * waiting to ship listed again: a list read before now can't show a sale made while they were off.
 * Turning them off clears the cutoff, and a later turn-on starts from that later moment.
 */
export async function setSaleAbsorption(
  db: PgQueryable,
  input: Readonly<{ accountId: string; connectionId: string; enabled: boolean }>,
  now: Date,
): Promise<SaleAbsorptionChange> {
  await lockSaleAbsorption(db, input.connectionId);
  const status = await readConnectionStatus(db, input.accountId, input.connectionId);
  if (status === undefined) return { kind: "connection-not-found" };
  const current = await readRow(db, input.connectionId);
  if (((current?.absorb_from ?? null) !== null) === input.enabled) return { kind: "state", state: state(current) };
  if (!input.enabled) {
    await db.query(
      `UPDATE channel_order_absorption SET absorb_from=NULL,interval_from=NULL,snapshot_id=NULL,
         snapshot_captured_at=NULL,revision=revision+1,updated_at=$2 WHERE connection_id=$1`,
      [input.connectionId, now],
    );
    return { kind: "state", state: state(await readRow(db, input.connectionId)) };
  }
  if (status !== "active" && status !== "paused") return { kind: "connection-not-active" };
  // The applied Live export: the newest Live snapshot whose capture instant was measured by the
  // connector or declared by the operator. An ingestion clock is not capture evidence.
  const [snapshot] = (
    await db.query<{ snapshot_id: string; captured_at: Date | string }>(
      `SELECT snapshot_id,captured_at FROM channel_inventory_snapshots
       WHERE connection_id=$1 AND surface='live' AND captured_at_source IN ('connector-captured','operator-declared')
       ORDER BY snapshot_generation DESC LIMIT 1`,
      [input.connectionId],
    )
  ).rows;
  const cutoff = saleAbsorptionCutoff(now, snapshot ? new Date(snapshot.captured_at) : null);
  await db.query(
    `INSERT INTO channel_order_absorption AS a
       (connection_id,account_id,absorb_from,interval_from,snapshot_id,snapshot_captured_at,revision,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,1,$7)
     ON CONFLICT (connection_id) DO UPDATE SET account_id=$2,absorb_from=$3,interval_from=$4,snapshot_id=$5,
       snapshot_captured_at=$6,revision=a.revision+1,updated_at=$7`,
    [
      input.connectionId,
      input.accountId,
      cutoff.absorbFrom,
      cutoff.intervalFrom,
      snapshot?.snapshot_id ?? null,
      snapshot ? new Date(snapshot.captured_at).toISOString() : null,
      now,
    ],
  );
  // Details read before this moment were kept as history only. Those sold from the start of the
  // snapshot interval are read once more by the next scan, which is where they raise attention.
  await db.query(
    `UPDATE channel_order_history_members AS m SET recorded_signature=NULL
     FROM channel_order_history AS h
     WHERE m.connection_id=$1 AND h.account_id=$2 AND h.order_number=m.order_number AND h.sold_at>=$3`,
    [input.connectionId, input.accountId, cutoff.intervalFrom ?? cutoff.absorbFrom],
  );
  // A list being read right now finds no due time when it settles, and is then asked for again from its start.
  await db.query(
    `UPDATE channel_order_history_scans SET new_orders_read=false,new_orders_due_at=NULL,new_orders_offset=0
     WHERE connection_id=$1 AND account_id=$2`,
    [input.connectionId, input.accountId],
  );
  return { kind: "state", state: state(await readRow(db, input.connectionId)) };
}

/**
 * Turns one order-history detail into a pending sale observation when the cutoff admits it. The
 * caller holds the connection's cutoff lock and history scan row, so the cutoff read here is the
 * committed one and the ordinal and the identity are stable.
 *
 * A first read becomes an observation only when it is sold in the snapshot interval or at or
 * after the cutoff, and is not already cancelled: a first-seen cancelled order consumed no stock.
 * A later read of an order that already has an observation is compared by its sale facts. An
 * identical read writes nothing; a changed one is a new observation that supersedes the unfinished
 * work of the earlier ones.
 */
export async function absorbHistoricalOrder(
  db: PgQueryable,
  scope: Readonly<{ accountId: string; connectionId: string }>,
  order: HistoricalOrder,
  now: Date,
): Promise<boolean> {
  const absorption = await readSaleAbsorption(db, scope.connectionId);
  if (!absorption) return false;
  const record = composeAbsorbedOrder(order);
  const facts = absorbedSaleFacts(record);
  const key = [scope.accountId, scope.connectionId, record.orderNumber, historyAbsorptionPullId];
  const [latest] = (
    await db.query<{ record: TcgplayerOrderObservation }>(
      `SELECT record FROM channel_order_observations
       WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND record->>'kind'='order'
       ORDER BY (pull_id=$4) DESC NULLS LAST,sequence DESC,received_at DESC LIMIT 1`,
      key,
    )
  ).rows;
  if (latest) {
    if (absorbedSaleFacts(latest.record) === facts) return false;
  } else {
    if (record.cancelled) return false;
    const absorbed = classifySaleAbsorption(absorption, record.soldAt);
    if (absorbed !== "sale" && absorbed !== "snapshot-interval") return false;
  }
  const [{ ordinal } = { ordinal: 0 }] = (
    await db.query<{ ordinal: number }>(
      `SELECT count(*)::integer AS ordinal FROM channel_order_observations
       WHERE account_id=$1 AND connection_id=$2 AND order_reference=$3 AND pull_id=$4`,
      key,
    )
  ).rows;
  const providerEventId =
    "tcgh.v1:" +
    createHash("sha256")
      .update(
        canonicalJson(["tcgplayer-history-absorption/v1", scope.connectionId, record.orderNumber, ordinal, facts]),
        "utf8",
      )
      .digest("hex");
  const inserted = await db.query(
    `INSERT INTO channel_order_observations
       (provider_event_id,connection_id,account_id,sequence,pull_id,order_reference,record,state,received_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,'pending',$8) ON CONFLICT DO NOTHING RETURNING provider_event_id`,
    [
      providerEventId,
      scope.connectionId,
      scope.accountId,
      ordinal,
      historyAbsorptionPullId,
      record.orderNumber,
      JSON.stringify(record),
      now,
    ],
  );
  return inserted.rows.length === 1;
}
