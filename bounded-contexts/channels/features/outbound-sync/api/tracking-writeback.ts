import { createHash, randomUUID } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelProviderIdentity } from "../../publication-port/domain/contracts";
import { OutboundSyncError, type ClaimedOperationClaimant, type ClaimedWriteBackOperation } from "../domain/contracts";
import {
  assertClaimedWriteBackOutcome,
  assertShipWithoutTrackingPayload,
  assertTrackingWriteBackPayload,
  shipWithoutTrackingOperationKind,
  trackingWriteBackOperationKind,
  withoutLetterMessage,
  type ClaimedWriteBackOutcome,
  type WriteBackPayload,
  type TrackingWriteBackPayload,
} from "../domain/tracking-writeback-codec";
import { payloadDigest } from "./payload-digest";

/** How a write-back ended: what the connector reported, or that its connection ended before it was handed out. */
export type TrackingWriteBackEnding =
  | ClaimedWriteBackOutcome["outcome"]
  | Readonly<{ kind: "rejected"; reason: "not-connected" }>;

export type TrackingWriteBackOperationRecord = Readonly<{
  operationId: string;
  connectionId: string;
  tenantId: string;
  sellerAccountId: string;
  packageId: string;
  recordId: string;
  externalOrderReference: string;
  operationKind: typeof trackingWriteBackOperationKind | typeof shipWithoutTrackingOperationKind;
  payload: WriteBackPayload;
  payloadDigest: string;
  status: "pending" | "in-flight" | "succeeded" | "failed";
  revision: number;
  attemptId: string | null;
  claimGeneration: number;
  claimantKind: "connector" | null;
  claimOwnerId: string | null;
  reservationId: string | null;
  claimedUntil: string | null;
  outcome: TrackingWriteBackEnding | null;
  enqueuedAt: string;
}>;

const columns = `operation_id,connection_id,tenant_id,seller_account_id,package_id,record_id,external_order_reference,operation_kind,payload,payload_digest,status,
  revision,attempt_id,claim_generation,claimant_kind,claim_owner_id,reservation_id,claimed_until,outcome,enqueued_at`;

function qualifiedColumns(alias: string): string {
  return columns
    .split(",")
    .map((column) => `${alias}.${column.trim()}`)
    .join(",");
}

export function deriveTrackingWriteBackOperationId(
  input: Readonly<{ kind?: WriteBackPayload["kind"]; connectionId: string; attemptKey: string }>,
) {
  return `ctw_${createHash("sha256")
    .update(
      `${input.kind === "ship-without-tracking" ? shipWithoutTrackingOperationKind : trackingWriteBackOperationKind}\0${input.connectionId}\0${input.attemptKey}`,
      "utf8",
    )
    .digest("hex")
    .slice(0, 40)}`;
}

export async function enqueueTrackingWriteBack(
  db: PgQueryable,
  input: Readonly<{
    tenantId: string;
    sellerAccountId: string;
    payload: WriteBackPayload;
    at: string;
  }>,
): Promise<void> {
  if (input.payload.kind === "tracking-writeback") assertTrackingWriteBackPayload(input.payload);
  else assertShipWithoutTrackingPayload(input.payload);
  const operationId = deriveTrackingWriteBackOperationId(input.payload);
  await db.query(
    `INSERT INTO channel_tracking_writeback_operations
      (operation_id,connection_id,tenant_id,seller_account_id,package_id,record_id,external_order_reference,operation_kind,payload,payload_digest,status,revision,enqueued_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,'pending',1,$11)
     ON CONFLICT (operation_id) DO NOTHING`,
    [
      operationId,
      input.payload.connectionId,
      input.tenantId,
      input.sellerAccountId,
      input.payload.packageId,
      input.payload.recordId,
      input.payload.externalOrderReference,
      input.payload.kind === "ship-without-tracking"
        ? shipWithoutTrackingOperationKind
        : trackingWriteBackOperationKind,
      JSON.stringify(input.payload),
      payloadDigest(input.payload),
      input.at,
    ],
  );
}

export async function reserveTrackingWriteBack(
  db: PgQueryable,
  input: Readonly<{
    connectionId: string;
    providerIdentity: ChannelProviderIdentity;
    claimant: ClaimedOperationClaimant;
    reservationId: string;
    reservedAt: string;
    leaseExpiresAt: string;
    attemptId: string;
    operationKinds?: readonly (typeof trackingWriteBackOperationKind | typeof shipWithoutTrackingOperationKind)[];
    /** Whether the claimant can send a letter's buyer a message. Any other is handed the letter without one. */
    letterMessages?: boolean;
  }>,
): Promise<ClaimedWriteBackOperation | null> {
  if (input.claimant.claimantKind !== "connector" || input.providerIdentity.providerKey !== "tcgplayer") return null;
  // Serialize claims for one connection so the in-flight-order backstop cannot
  // turn two concurrent claims for the same external order into a constraint error.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('tracking-writeback:' || $1, 0))", [
    input.connectionId,
  ]);
  const pending = await db.query<TrackingRow>(
    `SELECT ${columns} FROM channel_tracking_writeback_operations
     WHERE connection_id=$1 AND status='pending'
       AND operation_kind = ANY($2::text[])
       AND NOT EXISTS (
         SELECT 1 FROM channel_tracking_writeback_operations AS active
          WHERE active.connection_id=channel_tracking_writeback_operations.connection_id
            AND active.external_order_reference=channel_tracking_writeback_operations.external_order_reference
            AND active.status='in-flight'
       )
     ORDER BY enqueued_at,operation_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
    [input.connectionId, input.operationKinds ?? [trackingWriteBackOperationKind, shipWithoutTrackingOperationKind]],
  );
  const row = pending.rows[0];
  if (!row) return null;
  const member = mapTrackingRow(row);
  // The row keeps what was handed out, so the report is held to it and a later claim finds the same letter.
  const handedOut =
    member.payload.kind === "ship-without-tracking" && input.letterMessages !== true
      ? withoutLetterMessage(member.payload)
      : member.payload;
  const claimed = await db.query<TrackingRow>(
    `UPDATE channel_tracking_writeback_operations
       SET status='in-flight',revision=revision+1,attempt_id=$2,claim_generation=claim_generation+1,
           claimant_kind='connector',claim_owner_id=$3,reservation_id=$4,claimed_until=$5,
           attempt_count=attempt_count+1,first_claimed_at=COALESCE(first_claimed_at,$6),
           payload=$8::jsonb,payload_digest=$9
     WHERE operation_id=$1 AND status='pending' AND revision=$7
     RETURNING ${columns}`,
    [
      member.operationId,
      input.attemptId,
      input.claimant.claimantId,
      input.reservationId,
      input.leaseExpiresAt,
      input.reservedAt,
      member.revision,
      JSON.stringify(handedOut),
      payloadDigest(handedOut),
    ],
  );
  if (!claimed.rows[0]) throw new OutboundSyncError("stale-fence");
  const result = mapTrackingRow(claimed.rows[0]);
  return {
    operationId: result.operationId,
    attemptId: result.attemptId!,
    claimGeneration: result.claimGeneration,
    connectionId: result.connectionId,
    providerIdentity: input.providerIdentity,
    subject: { kind: "connection", connectionId: result.connectionId },
    operationKind: result.operationKind,
    packageId: result.packageId,
    recordId: result.recordId,
    externalOrderReference: result.externalOrderReference,
    payload: result.payload,
    payloadDigest: result.payloadDigest,
    enqueuedAt: result.enqueuedAt,
  } as ClaimedWriteBackOperation;
}

export async function lockReservedTrackingWriteBacks(db: PgQueryable, reservationId: string) {
  const result = await db.query<TrackingRow>(
    `SELECT ${columns} FROM channel_tracking_writeback_operations
     WHERE reservation_id=$1 AND status='in-flight' ORDER BY operation_id FOR UPDATE`,
    [reservationId],
  );
  return result.rows.map(mapTrackingRow);
}

export function assertTrackingWriteBackReportFence(
  member: TrackingWriteBackOperationRecord,
  report: ClaimedWriteBackOutcome,
  claimant: ClaimedOperationClaimant,
) {
  if (
    member.claimantKind !== claimant.claimantKind ||
    member.claimOwnerId !== claimant.claimantId ||
    member.attemptId !== report.attemptId ||
    member.claimGeneration !== report.claimGeneration ||
    member.recordId !== report.recordId ||
    member.payloadDigest !== report.payloadDigest
  )
    throw new OutboundSyncError("reservation-membership-mismatch");
}

export async function settleTrackingWriteBack(
  db: PgQueryable,
  member: TrackingWriteBackOperationRecord,
  report: ClaimedWriteBackOutcome,
  at: string,
) {
  assertClaimedWriteBackOutcome(report);
  if (report.outcome.kind === "not-attempted") {
    // It waits behind the others again, so an order TCGplayer won't show yet never holds them up.
    const released = await db.query(
      `UPDATE channel_tracking_writeback_operations
          SET status='pending',revision=revision+1,attempt_id=NULL,claimant_kind=NULL,
              claim_owner_id=NULL,reservation_id=NULL,claimed_until=NULL,outcome=NULL,terminal_at=NULL,
              enqueued_at=GREATEST(enqueued_at,$6::timestamptz)
        WHERE operation_id=$1 AND status='in-flight' AND revision=$2 AND attempt_id=$3
          AND claim_generation=$4 AND reservation_id=$5`,
      [member.operationId, member.revision, member.attemptId, member.claimGeneration, member.reservationId, at],
    );
    if (Number(released.rowCount ?? 0) !== 1) throw new OutboundSyncError("stale-fence");
    return "released" as const;
  }
  const result = await db.query(
    `UPDATE channel_tracking_writeback_operations
       SET status=$6,revision=revision+1,outcome=$7::jsonb,terminal_at=$8,claimed_until=NULL
     WHERE operation_id=$1 AND status='in-flight' AND revision=$2 AND attempt_id=$3
       AND claim_generation=$4 AND reservation_id=$5`,
    [
      member.operationId,
      member.revision,
      member.attemptId,
      member.claimGeneration,
      member.reservationId,
      report.outcome.kind === "applied" ? "succeeded" : "failed",
      JSON.stringify(report.outcome),
      at,
    ],
  );
  if (Number(result.rowCount ?? 0) !== 1) throw new OutboundSyncError("stale-fence");
  return "terminal" as const;
}

export async function recoverExpiredTrackingWriteBacks(db: PgQueryable, at: string) {
  const result = await db.query<TrackingRow>(
    `UPDATE channel_tracking_writeback_operations AS operation
       SET status='failed',revision=operation.revision+1,claimant_kind=NULL,
           claim_owner_id=NULL,reservation_id=NULL,claimed_until=NULL,
           outcome='{"kind":"outcome-unknown","reason":"lease-expired"}'::jsonb,terminal_at=$1
     FROM (SELECT operation_id,revision,claim_generation FROM channel_tracking_writeback_operations
            WHERE status='in-flight' AND claimed_until <= $1 ORDER BY claimed_until,operation_id LIMIT 100 FOR UPDATE SKIP LOCKED) expired
     WHERE operation.operation_id=expired.operation_id AND operation.status='in-flight'
       AND operation.revision=expired.revision AND operation.claim_generation=expired.claim_generation
     RETURNING ${qualifiedColumns("operation")}`,
    [at],
  );
  return result.rows.map(mapTrackingRow);
}

/** Nothing was sent for these, and their connection is gone, so the seller marks the orders shipped by hand. */
export async function endPendingTrackingWriteBacks(db: PgQueryable, at: string) {
  const result = await db.query<TrackingRow>(
    `UPDATE channel_tracking_writeback_operations AS operation
       SET status='failed',revision=operation.revision+1,
           outcome='{"kind":"rejected","reason":"not-connected"}'::jsonb,terminal_at=$1
     FROM (SELECT waiting.operation_id FROM channel_tracking_writeback_operations waiting
            JOIN channel_connections connection ON connection.connection_id=waiting.connection_id
              AND connection.status='disconnected'
            WHERE waiting.status='pending'
            ORDER BY waiting.enqueued_at,waiting.operation_id LIMIT 100 FOR UPDATE OF waiting SKIP LOCKED) ended
     WHERE operation.operation_id=ended.operation_id
     RETURNING ${qualifiedColumns("operation")}`,
    [at],
  );
  return result.rows.map(mapTrackingRow);
}

type TrackingRow = Readonly<{
  operation_id: string;
  connection_id: string;
  tenant_id: string;
  seller_account_id: string;
  package_id: string;
  record_id: string;
  external_order_reference: string;
  payload: unknown;
  operation_kind: string;
  payload_digest: string;
  status: TrackingWriteBackOperationRecord["status"];
  revision: string | number;
  attempt_id: string | null;
  claim_generation: string | number;
  claimant_kind: "connector" | null;
  claim_owner_id: string | null;
  reservation_id: string | null;
  claimed_until: Date | string | null;
  outcome: unknown;
  enqueued_at: Date | string;
}>;
function mapTrackingRow(row: TrackingRow): TrackingWriteBackOperationRecord {
  if (row.operation_kind === trackingWriteBackOperationKind) assertTrackingWriteBackPayload(row.payload);
  else if (row.operation_kind === shipWithoutTrackingOperationKind) assertShipWithoutTrackingPayload(row.payload);
  else throw new OutboundSyncError("invalid-input");
  if (
    payloadDigest(row.payload) !== row.payload_digest ||
    (row.operation_kind === trackingWriteBackOperationKind) !== (row.payload.kind === "tracking-writeback") ||
    row.payload.connectionId !== row.connection_id ||
    row.payload.packageId !== row.package_id ||
    row.payload.recordId !== row.record_id ||
    row.payload.externalOrderReference !== row.external_order_reference
  )
    throw new OutboundSyncError("stale-fence");
  const outcome = row.outcome === null ? null : (row.outcome as TrackingWriteBackEnding);
  return {
    operationId: row.operation_id,
    connectionId: row.connection_id,
    tenantId: row.tenant_id,
    sellerAccountId: row.seller_account_id,
    packageId: row.package_id,
    recordId: row.record_id,
    externalOrderReference: row.external_order_reference,
    payload: row.payload,
    payloadDigest: row.payload_digest,
    status: row.status,
    revision: Number(row.revision),
    attemptId: row.attempt_id,
    claimGeneration: Number(row.claim_generation),
    claimantKind: row.claimant_kind,
    claimOwnerId: row.claim_owner_id,
    reservationId: row.reservation_id,
    claimedUntil: timestamp(row.claimed_until),
    outcome,
    enqueuedAt: timestamp(row.enqueued_at)!,
    operationKind: row.operation_kind as
      | typeof trackingWriteBackOperationKind
      | typeof shipWithoutTrackingOperationKind,
  };
}
function timestamp(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}
