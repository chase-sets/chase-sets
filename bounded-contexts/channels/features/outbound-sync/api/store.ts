import { createHash, randomUUID } from "node:crypto";
import { withPgTransaction, type PgQueryable } from "@chase-sets/event-core-postgres";
import { parseGlobalPosition } from "@chase-sets/event-core/storage";
import {
  assertAdditionalOutboundHold,
  readsAdmittedUnderHold,
  resolveConnectionExecutionAdmission,
} from "../domain/admission";
import {
  OutboundSyncError,
  connectionWideStagedHolds,
  connectorClaimCapabilities,
  outboundOperationKinds,
  type ClaimedOperationReservation,
  type ClaimedSubjectOperation,
  type EnqueueOutboundOperation,
  type EnqueueOutboundReconciliationRepair,
  type EnqueueOutboundRepush,
  type OutboundConnection,
  type OutboundOperationLane,
  type OutboundOperationRecord,
  type OutboundOperationStatusRecord,
  type OutboundSyncRuntimeDependencies,
  type ReserveClaimedOutboundOperationsInput,
  type ReserveConnectorClaimedOperationsInput,
} from "../domain/contracts";
import { assertEnqueueOutboundOperation, assertOutboundClaimLeaseMs } from "../domain/validation";
import { heldRaiseReason, raiseRecheckReason } from "../domain/held-raise";
import { readRaiseHold, type RaiseHold } from "../../tcgplayer-orders/read-model/raise-hold";
import { markHeldRaises, sortHeldRaises, type LoweredPayload } from "./held-raises";
import { payloadDigest } from "./payload-digest";
import { reserveOrderPull } from "./order-pull";
import { reserveLiveExport } from "./live-export";
import { reserveTrackingWriteBack } from "./tracking-writeback";

type OperationRow = Readonly<{
  operation_id: string;
  connection_id: string;
  channel_listing_id: string;
  listing_id: string;
  operation_kind: "publish" | "update" | "delist";
  operation_origin: "desired-state" | "repush" | "reconciliation-repair";
  listing_revision: string | number;
  source_desired_state_sequence: string | number;
  payload: unknown;
  payload_digest: string;
  status: "pending" | "in-flight" | "succeeded" | "failed";
  revision: string | number;
  attempt_id: string | null;
  claim_generation: string | number;
  claimant_kind: "inline" | "connector" | "manual" | null;
  claim_owner_id: string | null;
  reservation_id: string | null;
  claimed_until: Date | string | null;
  attempt_count: number | string;
  next_attempt_at: Date | string;
  last_rejection_code: string | null;
  terminal_reason: string | null;
  link_write_state: "pending" | "applied" | "link-write-refused";
  source_event_id: string;
  source_stream_id: string;
  source_stream_version: string | number;
  source_global_position: string | number | bigint;
  source_desired_state_hash: string;
  source_occurred_at: Date | string;
  enqueued_at: Date | string;
  first_claimed_at: Date | string | null;
  terminal_at: Date | string | null;
}>;

type ConnectionRow = Readonly<{
  connection_id: string;
  provider_key: string;
  environment: "sandbox" | "production";
  status: "pending-setup" | "active" | "paused" | "disconnected";
}>;

type LaneRow = Readonly<{
  connection_id: string;
  channel_listing_id: string;
  generation: string | number;
  blocked_operation_id: string | null;
  blocked_reason: string | null;
  blocked_at: Date | string | null;
  cleared_at: Date | string | null;
  revision: string | number;
}>;

const operationColumns = `operation_id, connection_id, channel_listing_id, listing_id, operation_kind, operation_origin,
  listing_revision, source_desired_state_sequence, payload, payload_digest, status, revision,
  attempt_id, claim_generation, claimant_kind, claim_owner_id, reservation_id, claimed_until,
  attempt_count, next_attempt_at, last_rejection_code, terminal_reason, link_write_state,
  source_event_id, source_stream_id, source_stream_version, source_global_position,
  source_desired_state_hash, source_occurred_at, enqueued_at, first_claimed_at, terminal_at`;

const heldRaisesPerRound = 1000;
const heldRaiseRounds = 10;

const laneColumns = `connection_id, channel_listing_id, generation, blocked_operation_id,
  blocked_reason, blocked_at, cleared_at, revision`;

/** Lets a stopped listing send changes again. Fails when the lane moved since `expectedRevision` was read. */
export async function clearOutboundLane(
  db: PgQueryable,
  input: Readonly<{ connectionId: string; channelListingId: string; expectedRevision: number; at: string }>,
): Promise<OutboundOperationLane> {
  const result = await db.query<LaneRow>(
    `UPDATE channel_outbound_lanes
     SET generation = generation + 1, blocked_operation_id = NULL, blocked_reason = NULL,
         blocked_at = NULL, cleared_at = $4, revision = revision + 1
     WHERE connection_id = $1 AND channel_listing_id = $2 AND revision = $3
     RETURNING ${laneColumns}`,
    [input.connectionId, input.channelListingId, input.expectedRevision, input.at],
  );
  if (!result.rows[0]) throw new OutboundSyncError("stale-fence");
  return mapLane(result.rows[0]);
}

export function createOutboundOperationStore(
  dependencies: OutboundSyncRuntimeDependencies,
  options: Readonly<{ assertDelistDirective: (value: unknown) => void }>,
) {
  const now = () => (dependencies.clock?.now() ?? new Date()).toISOString();

  return {
    enqueueDesiredState: async (input: EnqueueOutboundOperation): Promise<OutboundOperationRecord | null> => {
      assertEnqueueOutboundOperation(input, options.assertDelistDirective);
      const digest = payloadDigest(input.payload);
      const operationId = deriveOperationId(input);
      return withPgTransaction(dependencies.db, async (db) => {
        await db.query(
          `INSERT INTO channel_outbound_lanes (connection_id, channel_listing_id)
           VALUES ($1, $2)
           ON CONFLICT (connection_id, channel_listing_id) DO NOTHING`,
          [input.connectionId, input.channelListingId],
        );
        await db.query(
          `SELECT revision FROM channel_outbound_lanes
           WHERE connection_id = $1 AND channel_listing_id = $2
           FOR UPDATE`,
          [input.connectionId, input.channelListingId],
        );
        const current = await db.query<
          Pick<
            OperationRow,
            "operation_id" | "operation_origin" | "status" | "revision" | "source_desired_state_sequence"
          >
        >(
          `SELECT operation_id, operation_origin, status, revision, source_desired_state_sequence
           FROM channel_outbound_operations
           WHERE connection_id = $1 AND channel_listing_id = $2
           ORDER BY source_desired_state_sequence DESC
           FOR UPDATE`,
          [input.connectionId, input.channelListingId],
        );
        if (current.rows.some((row) => Number(row.source_desired_state_sequence) >= input.desiredStateSequence))
          return null;
        const enqueuedAt = now();
        const supersededOperations = current.rows
          .filter(
            (row) =>
              row.status === "pending" &&
              row.operation_origin !== "desired-state" &&
              Number(row.source_desired_state_sequence) < input.desiredStateSequence,
          )
          .map((row) => ({ operation_id: row.operation_id, revision: Number(row.revision) }));
        const terminalized = await db.query(
          `WITH candidates AS (
             SELECT * FROM jsonb_to_recordset($1::jsonb) AS candidate(operation_id text,revision bigint)
           )
           UPDATE channel_outbound_operations AS operation
           SET status='failed',revision=operation.revision+1,
               terminal_reason='superseded-by-newer-desired-state',terminal_at=$2
           FROM candidates AS candidate
           WHERE operation.operation_id=candidate.operation_id AND operation.revision=candidate.revision
             AND operation.status='pending' AND operation.operation_origin<>'desired-state'`,
          [JSON.stringify(supersededOperations), enqueuedAt],
        );
        if (Number(terminalized.rowCount ?? 0) !== supersededOperations.length) {
          throw new OutboundSyncError("stale-fence");
        }
        const pending = current.rows.find(
          (row) => row.status === "pending" && row.operation_origin === "desired-state",
        );
        const values = operationValues(operationId, input, digest, enqueuedAt);
        const result = pending
          ? await db.query<OperationRow>(
              `UPDATE channel_outbound_operations
               SET operation_id = $1, listing_id = $2, operation_kind = $3, operation_origin = 'desired-state', listing_revision = $4,
                   source_desired_state_sequence = $5, payload = $6::jsonb, payload_digest = $7,
                   revision = revision + 1, attempt_id = NULL, claimant_kind = NULL,
                   claim_owner_id = NULL, reservation_id = NULL, claimed_until = NULL,
                   next_attempt_at = $8, last_rejection_code = NULL, terminal_reason = NULL,
                   link_write_state = 'pending', source_event_id = $9, source_stream_id = $10,
                   source_stream_version = $11, source_global_position = $12,
                   source_desired_state_hash = $13, source_occurred_at = $14, enqueued_at = $8,
                   first_claimed_at = NULL, terminal_at = NULL, attempt_count = 0, staged_hold_count = 0
               WHERE operation_id = $15 AND status = 'pending' AND revision = $16
               RETURNING ${operationColumns}`,
              [
                operationId,
                input.listingId,
                input.operationKind,
                input.listingRevision,
                input.desiredStateSequence,
                JSON.stringify(input.payload),
                digest,
                enqueuedAt,
                input.envelope.sourceEventId,
                input.envelope.sourceStreamId,
                input.envelope.sourceStreamVersion,
                input.envelope.sourceGlobalPosition,
                input.desiredStateHash,
                input.envelope.sourceOccurredAt,
                pending.operation_id,
                pending.revision,
              ],
            )
          : await db.query<OperationRow>(
              `INSERT INTO channel_outbound_operations (
                 operation_id, connection_id, channel_listing_id, listing_id, operation_kind, operation_origin,
                 listing_revision, source_desired_state_sequence, payload, payload_digest,
                 status, revision, next_attempt_at, source_event_id, source_stream_id,
                 source_stream_version, source_global_position, source_desired_state_hash,
                 source_occurred_at, enqueued_at
               ) VALUES ($1,$2,$3,$4,$5,'desired-state',$6,$7,$8::jsonb,$9,'pending',1,$10,$11,$12,$13,$14,$15,$16,$10)
               RETURNING ${operationColumns}`,
              values,
            );
        const row = result.rows[0];
        if (!row) throw new OutboundSyncError("stale-fence");
        return mapOperation(row);
      });
    },

    enqueueRepush: async (
      input: EnqueueOutboundRepush,
      transaction?: PgQueryable,
    ): Promise<OutboundOperationRecord | null> => {
      assertEnqueueOutboundOperation(input, options.assertDelistDirective, ["repushOperationId"]);
      if (!input.repushOperationId || input.repushOperationId.length > 512)
        throw new OutboundSyncError("invalid-input");
      const digest = payloadDigest(input.payload);
      const operationId = deriveOutboundRepushOperationId(input);
      const enqueue = async (db: PgQueryable) => {
        await db.query(
          `INSERT INTO channel_outbound_lanes (connection_id,channel_listing_id) VALUES ($1,$2)
           ON CONFLICT DO NOTHING`,
          [input.connectionId, input.channelListingId],
        );
        await db.query(
          `SELECT revision FROM channel_outbound_lanes
           WHERE connection_id=$1 AND channel_listing_id=$2 FOR UPDATE`,
          [input.connectionId, input.channelListingId],
        );
        const replay = await db.query<OperationRow>(
          `SELECT ${operationColumns} FROM channel_outbound_operations WHERE operation_id=$1 FOR UPDATE`,
          [operationId],
        );
        if (replay.rows[0]) {
          const row = replay.rows[0];
          if (
            row.operation_origin !== "repush" ||
            row.connection_id !== input.connectionId ||
            row.channel_listing_id !== input.channelListingId ||
            row.listing_id !== input.listingId ||
            row.operation_kind !== input.operationKind ||
            Number(row.listing_revision) !== input.listingRevision ||
            Number(row.source_desired_state_sequence) !== input.desiredStateSequence ||
            row.source_desired_state_hash !== input.desiredStateHash ||
            row.payload_digest !== digest ||
            row.source_event_id !== input.envelope.sourceEventId ||
            row.source_stream_id !== input.envelope.sourceStreamId ||
            Number(row.source_stream_version) !== input.envelope.sourceStreamVersion ||
            String(row.source_global_position) !== String(input.envelope.sourceGlobalPosition) ||
            timestamp(row.source_occurred_at) !== input.envelope.sourceOccurredAt
          ) {
            throw new OutboundSyncError("stale-fence", "Repush identity was reused with different input.");
          }
          return mapOperation(row);
        }
        const current = await db.query<Pick<OperationRow, "status" | "source_desired_state_sequence">>(
          `SELECT status,source_desired_state_sequence FROM channel_outbound_operations
           WHERE connection_id=$1 AND channel_listing_id=$2 ORDER BY source_desired_state_sequence DESC,revision DESC FOR UPDATE`,
          [input.connectionId, input.channelListingId],
        );
        if (current.rows.some((row) => row.status === "pending" || row.status === "in-flight")) return null;
        if (
          current.rows.length > 0 &&
          Number(current.rows[0]!.source_desired_state_sequence) !== input.desiredStateSequence
        ) {
          throw new OutboundSyncError("stale-fence", "Repush basis is not the current desired state.");
        }
        const enqueuedAt = now();
        const result = await db.query<OperationRow>(
          `INSERT INTO channel_outbound_operations (
             operation_id,connection_id,channel_listing_id,listing_id,operation_kind,operation_origin,
             listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,
             source_event_id,source_stream_id,source_stream_version,source_global_position,
             source_desired_state_hash,source_occurred_at,enqueued_at
           ) VALUES ($1,$2,$3,$4,$5,'repush',$6,$7,$8::jsonb,$9,'pending',1,$10,$11,$12,$13,$14,$15,$16,$10)
           RETURNING ${operationColumns}`,
          operationValues(operationId, input, digest, enqueuedAt),
        );
        return mapOperation(result.rows[0]!);
      };
      return transaction ? enqueue(transaction) : withPgTransaction(dependencies.db, enqueue);
    },

    enqueueReconciliationRepair: async (
      input: EnqueueOutboundReconciliationRepair,
    ): Promise<OutboundOperationRecord | null> => {
      assertEnqueueOutboundOperation(input, options.assertDelistDirective, ["reconciliationRepairId"]);
      if (!input.reconciliationRepairId || input.reconciliationRepairId.length > 512) {
        throw new OutboundSyncError("invalid-input");
      }
      const payloadHash = payloadDigest(input.payload);
      const operationId = `cop_${createHash("sha256")
        .update(
          `reconciliation-repair\0${input.connectionId}\0${input.channelListingId}\0${input.reconciliationRepairId}`,
          "utf8",
        )
        .digest("hex")
        .slice(0, 40)}`;
      return withPgTransaction(dependencies.db, async (db) => {
        const replay = await db.query<OperationRow>(
          `SELECT ${operationColumns} FROM channel_outbound_operations WHERE operation_id=$1 FOR UPDATE`,
          [operationId],
        );
        if (replay.rows[0]) {
          assertRepairReplay(replay.rows[0], input, payloadHash);
          return replay.rows[0].status === "failed" ? null : mapOperation(replay.rows[0]);
        }
        await db.query(
          `INSERT INTO channel_outbound_lanes (connection_id,channel_listing_id) VALUES ($1,$2)
           ON CONFLICT DO NOTHING`,
          [input.connectionId, input.channelListingId],
        );
        await db.query(
          `SELECT revision FROM channel_outbound_lanes
           WHERE connection_id=$1 AND channel_listing_id=$2 FOR UPDATE`,
          [input.connectionId, input.channelListingId],
        );
        const latest = await db.query<Pick<OperationRow, "source_desired_state_sequence">>(
          `SELECT source_desired_state_sequence FROM channel_outbound_operations
           WHERE connection_id=$1 AND channel_listing_id=$2
           ORDER BY source_desired_state_sequence DESC,revision DESC LIMIT 1 FOR UPDATE`,
          [input.connectionId, input.channelListingId],
        );
        if (latest.rows[0] && Number(latest.rows[0].source_desired_state_sequence) > input.desiredStateSequence) {
          throw new OutboundSyncError("stale-fence", "Reconciliation repair basis is not current.");
        }
        const enqueuedAt = now();
        const inserted = await db.query<OperationRow>(
          `INSERT INTO channel_outbound_operations (
             operation_id,connection_id,channel_listing_id,listing_id,operation_kind,operation_origin,
             listing_revision,source_desired_state_sequence,payload,payload_digest,status,revision,next_attempt_at,
             source_event_id,source_stream_id,source_stream_version,source_global_position,
             source_desired_state_hash,source_occurred_at,enqueued_at
           ) VALUES ($1,$2,$3,$4,$5,'reconciliation-repair',$6,$7,$8::jsonb,$9,'pending',1,$10,$11,$12,$13,$14,$15,$16,$10)
           RETURNING ${operationColumns}`,
          operationValues(operationId, input, payloadHash, enqueuedAt),
        );
        return mapOperation(inserted.rows[0]!);
      });
    },

    readOutboundOperationsByIds: async (
      input: Readonly<{ connectionId: string; operationIds: readonly string[] }>,
    ): Promise<readonly OutboundOperationStatusRecord[]> => {
      if (
        typeof input !== "object" ||
        input === null ||
        Array.isArray(input) ||
        Object.keys(input).some((key) => key !== "connectionId" && key !== "operationIds") ||
        typeof input.connectionId !== "string" ||
        input.connectionId.length === 0 ||
        input.connectionId.length > 512 ||
        !Array.isArray(input.operationIds) ||
        input.operationIds.length > 100_000 ||
        new Set(input.operationIds).size !== input.operationIds.length ||
        input.operationIds.some(
          (operationId) => typeof operationId !== "string" || !/^cop_[a-f0-9]{40}$/.test(operationId),
        )
      ) {
        throw new OutboundSyncError("invalid-input", "Outbound operation IDs must be unique and bounded.");
      }
      if (input.operationIds.length === 0) return [];
      const result = await dependencies.db.query<
        Pick<
          OperationRow,
          | "operation_id"
          | "connection_id"
          | "channel_listing_id"
          | "listing_id"
          | "operation_kind"
          | "listing_revision"
          | "source_desired_state_sequence"
          | "source_desired_state_hash"
          | "status"
        >
      >(
        `SELECT operation_id,connection_id,channel_listing_id,listing_id,operation_kind,listing_revision,
                source_desired_state_sequence,source_desired_state_hash,status
         FROM channel_outbound_operations
         WHERE connection_id=$1 AND operation_id=ANY($2::text[])
         ORDER BY operation_id`,
        [input.connectionId, input.operationIds],
      );
      return result.rows.map((row) => ({
        operationId: row.operation_id,
        connectionId: row.connection_id,
        channelListingId: row.channel_listing_id,
        listingId: row.listing_id,
        operationKind: row.operation_kind,
        listingRevision: Number(row.listing_revision),
        sourceDesiredStateSequence: Number(row.source_desired_state_sequence),
        sourceDesiredStateHash: row.source_desired_state_hash,
        status: row.status,
      }));
    },

    reserveClaimedOutboundOperations: async (
      input: ReserveClaimedOutboundOperationsInput,
    ): Promise<ClaimedOperationReservation | null> => {
      assertReserveClaimedOutboundOperationsInput(input);
      return withPgTransaction(dependencies.db, (db) => reserveClaimedOutboundOperations(dependencies, db, input, now));
    },

    reserveClaimedOutboundOperationsInTransaction: async (
      input: ReserveClaimedOutboundOperationsInput,
      db: PgQueryable,
    ): Promise<ClaimedOperationReservation | null> => {
      assertReserveClaimedOutboundOperationsInput(input);
      return reserveClaimedOutboundOperations(dependencies, db, input, now);
    },

    reserveConnectorClaimedOperations: async (
      input: ReserveConnectorClaimedOperationsInput,
    ): Promise<ClaimedOperationReservation<ClaimedSubjectOperation> | null> => {
      const { capabilities, letterMessages, raisesWait, unseenWaits, ...reservation } = input;
      assertReserveClaimedOutboundOperationsInput(reservation, true);
      if (
        reservation.claimant.claimantKind !== "connector" ||
        !Array.isArray(capabilities) ||
        new Set(capabilities).size !== capabilities.length ||
        capabilities.some((capability) => !connectorClaimCapabilities.includes(capability))
      ) {
        throw new OutboundSyncError("invalid-input", "connector claim capabilities are invalid.");
      }
      return withPgTransaction(dependencies.db, (db) =>
        reserveClaimedOutboundOperations(dependencies, db, reservation, now, capabilities, letterMessages, {
          raisesWait: raisesWait === true,
          unseenWaits: unseenWaits === true,
        }),
      );
    },
  };
}

function assertReserveClaimedOutboundOperationsInput(input: ReserveClaimedOutboundOperationsInput, feed = false): void {
  if (!feed && input.claimant.claimantKind === "connector" && input.purpose !== "listing-composition")
    throw new OutboundSyncError("invalid-input", "Connector work requires a capability-gated claim.");
  assertOutboundClaimLeaseMs(input.leaseMs);
  if (input.maxLeaseExpiresAtMs !== undefined && !Number.isSafeInteger(input.maxLeaseExpiresAtMs))
    throw new OutboundSyncError("invalid-input", "Invalid lease expiry ceiling.");
  if (!Number.isSafeInteger(input.maxOperations) || input.maxOperations < 1 || input.maxOperations > 1_000_000) {
    throw new OutboundSyncError("invalid-input", "maxOperations must be an integer from 1 to 1000000.");
  }
  if (!input.claimant.claimantId || !["connector", "manual"].includes(input.claimant.claimantKind)) {
    throw new OutboundSyncError("invalid-input", "claimant is invalid.");
  }
}

type OrdersToRead = Readonly<{ raisesWait: boolean; unseenWaits: boolean }>;

async function reserveClaimedOutboundOperations(
  dependencies: OutboundSyncRuntimeDependencies,
  db: PgQueryable,
  input: ReserveClaimedOutboundOperationsInput,
  now: () => string,
): Promise<ClaimedOperationReservation | null>;
async function reserveClaimedOutboundOperations(
  dependencies: OutboundSyncRuntimeDependencies,
  db: PgQueryable,
  input: ReserveClaimedOutboundOperationsInput,
  now: () => string,
  capabilities: ReserveConnectorClaimedOperationsInput["capabilities"],
  letterMessages?: boolean,
  orders?: OrdersToRead,
): Promise<ClaimedOperationReservation<ClaimedSubjectOperation> | null>;
async function reserveClaimedOutboundOperations(
  dependencies: OutboundSyncRuntimeDependencies,
  db: PgQueryable,
  input: ReserveClaimedOutboundOperationsInput,
  now: () => string,
  capabilities?: ReserveConnectorClaimedOperationsInput["capabilities"],
  letterMessages?: boolean,
  orders: OrdersToRead = { raisesWait: false, unseenWaits: false },
): Promise<ClaimedOperationReservation<ClaimedSubjectOperation> | null> {
  const connection = await readConnection(db, input.connectionId, true);
  if (!connection) throw new OutboundSyncError("connection-not-found");
  if (connection.status !== "active") throw new OutboundSyncError("connection-not-active");
  const admission = resolveConnectionExecutionAdmission(input.registry, connection);
  if (admission.kind !== "claimed") throw new OutboundSyncError("execution-mode-mismatch");
  const additionalHold = await dependencies.readAdditionalOutboundHold(
    { connectionId: connection.connectionId, providerIdentity: admission.providerIdentity },
    db,
  );
  assertAdditionalOutboundHold(additionalHold);
  // A held connection still claims the reads that let it recover; everything else below is a write.
  const { held } = additionalHold;
  const reads = readsAdmittedUnderHold(additionalHold);
  const claimsLiveExport = reads.liveExport && Boolean(capabilities?.includes("tcgplayer-live-export"));
  const claimsOrderPull = reads.orderPull && Boolean(capabilities?.includes("tcgplayer-order-pull"));
  if (held && !claimsLiveExport && !claimsOrderPull) return null;
  const reservationId = `cor_${randomUUID()}`;
  const reservedAt = now();
  const expiresAtMs = Date.parse(reservedAt) + input.leaseMs;
  if (input.maxLeaseExpiresAtMs !== undefined && expiresAtMs >= input.maxLeaseExpiresAtMs) return null;
  const leaseExpiresAt = new Date(expiresAtMs).toISOString();
  const reservation = {
    reservationId,
    connectionId: input.connectionId,
    providerIdentity: admission.providerIdentity,
    claimant: input.claimant,
    reservedAt,
    leaseExpiresAt,
  };
  if (claimsLiveExport) {
    const live = await reserveLiveExport(db, { ...reservation, attemptId: `coa_${randomUUID()}` });
    if (live) return { ...reservation, operations: [live] };
  }
  const writeBackKinds = ["tcgplayer-tracking-writeback", "tcgplayer-ship-without-tracking"] as const;
  const admittedWriteBackKinds =
    capabilities && !held ? writeBackKinds.filter((kind) => capabilities.includes(kind)) : [];
  if (admittedWriteBackKinds.length) {
    const writeBack = await reserveTrackingWriteBack(db, {
      ...reservation,
      attemptId: `coa_${randomUUID()}`,
      operationKinds: admittedWriteBackKinds,
      letterMessages,
    });
    if (writeBack) return { ...reservation, operations: [writeBack] };
  }
  const listingKinds = held
    ? []
    : capabilities
      ? outboundOperationKinds.filter((kind) => capabilities.includes(kind))
      : outboundOperationKinds;
  // Only the seller's extension is held: a file the seller prepares and uploads themselves goes on.
  const holdsRaises =
    capabilities !== undefined && listingKinds.length > 0 && admission.providerIdentity.providerKey === "tcgplayer";
  const lastingHold = holdsRaises ? await readRaiseHold(db, input.connectionId, new Date(reservedAt)) : null;
  const raisesWait = holdsRaises && orders.raisesWait;
  const raiseHold: RaiseHold | null = raisesWait ? { reason: "orders-unread", skus: null } : lastingHold;
  // A read that is about to finish is no hold to show the seller, so what waits for it alone is not marked.
  const marksHeld = !raisesWait || (lastingHold !== null && lastingHold.skus === null);
  const readCandidates = (limit: number, setAside: readonly string[] = []) =>
    db.query<OperationRow>(
      `SELECT ${operationColumns.replaceAll(/\b([a-z][a-z0-9_]*)\b/g, "operation.$1")}
           FROM channel_outbound_operations AS operation
           JOIN channel_outbound_lanes AS lane
             ON lane.connection_id = operation.connection_id
            AND lane.channel_listing_id = operation.channel_listing_id
           WHERE operation.connection_id = $1
             AND operation.operation_kind = ANY($4::text[])
             AND operation.status = 'pending'
             AND (operation.next_attempt_at <= $2 OR ($5 = 'manual' AND operation.staged_hold_count > 0)
               OR (operation.last_rejection_code = $7 AND ($5 = 'manual' OR $8))
               -- It waited for a newer read of Live, which has come.
               OR (operation.last_rejection_code = 'staged-liveSnapshot'
                 AND operation.staged_hold_revision = operation.revision
                 AND EXISTS (SELECT 1 FROM channel_inventory_snapshots AS live
                   WHERE live.connection_id = operation.connection_id AND live.provider_key = 'tcgplayer'
                     AND live.surface = 'live' AND live.captured_at > operation.staged_hold_at)))
             AND ($5 <> 'connector' OR NOT EXISTS (
               SELECT 1 FROM channel_outbound_operations AS pause
               WHERE pause.connection_id=$1 AND pause.status='pending' AND pause.next_attempt_at > $2
                 AND pause.last_rejection_code = ANY($6::text[])
             ))
             AND lane.blocked_operation_id IS NULL
             -- A blocked listing's last change stays queued until it wants a newer one. Claimed, it would be refused
             -- along with every other listing in the reservation, so it waits here instead.
             -- So does a change for a listing without a TCGplayer row, which the extension can only give back. Linking
             -- the listing replaces it with one that is due at once.
             AND ($5 <> 'connector' OR NOT EXISTS (
               SELECT 1 FROM channels_channel_listing_links AS link
               WHERE link.connection_id=operation.connection_id AND link.listing_id=operation.listing_id
                 AND link.channel_listing_id=operation.channel_listing_id
                 AND (link.publish_state='blocked'
                   OR ($11 AND link.external_listing_id IS NULL AND operation.operation_kind<>'delist'))
             ))
             -- Only the first waiting change of each listing. They are read once per query: asked for each
             -- change, the whole queue was read again every time while the server's statistics were older than a burst.
             -- As an array the server always expects few of them and looks them up by hash, whatever its statistics say.
             AND (operation.operation_id IN (SELECT unnest(ARRAY(
               SELECT DISTINCT ON (earliest.channel_listing_id) earliest.operation_id
               FROM channel_outbound_operations AS earliest
               WHERE earliest.connection_id=$1 AND earliest.status='pending'
               ORDER BY earliest.channel_listing_id, earliest.enqueued_at,
                        CASE earliest.operation_origin WHEN 'reconciliation-repair' THEN 1 ELSE 0 END,
                        earliest.operation_id
             )))) IS TRUE
             AND NOT EXISTS (
               SELECT 1 FROM channel_outbound_operations AS active
               WHERE active.connection_id = operation.connection_id
                 AND active.channel_listing_id = operation.channel_listing_id
                 AND active.status = 'in-flight'
             )
             AND operation.operation_id <> ALL($10::text[])
           -- While raises are held, those already looked at come last, the longest ago first. A lower quantity or a
           -- price behind any number of them is then found, and every one of them is looked at in turn.
           ORDER BY ($9 AND operation.last_rejection_code IS NOT DISTINCT FROM $7),
             CASE WHEN $9 AND operation.last_rejection_code = $7 THEN operation.next_attempt_at END,
             operation.enqueued_at, operation.operation_id
           LIMIT $3
           FOR UPDATE OF operation SKIP LOCKED`,
      [
        input.connectionId,
        reservedAt,
        limit,
        listingKinds,
        input.claimant.claimantKind,
        connectionWideStagedHolds.map((reason) => `staged-${reason}`),
        heldRaiseReason,
        raiseHold === null || raiseHold.skus !== null,
        raiseHold !== null,
        setAside,
        admission.providerIdentity.providerKey === "tcgplayer",
      ],
    );
  let selected: { rows: readonly OperationRow[] } = { rows: [] };
  let lowered: ReadonlyMap<string, LoweredPayload> = new Map();
  if (listingKinds.length && !raiseHold) selected = await readCandidates(input.maxOperations);
  // Many raises can wait in front of a lower quantity or a price, so each round looks past the ones already set aside.
  const setAside: string[] = [];
  for (let round = 0; raiseHold && round < heldRaiseRounds && selected.rows.length === 0; round += 1) {
    const candidates = await readCandidates(Math.max(input.maxOperations, heldRaisesPerRound), setAside);
    if (candidates.rows.length === 0) break;
    const sorted = await sortHeldRaises(db, input.connectionId, raiseHold, candidates.rows, orders.unseenWaits);
    if (marksHeld) await markHeldRaises(db, sorted.held, reservedAt);
    setAside.push(...sorted.held, ...sorted.unseen);
    ({ lowered } = sorted);
    selected = { rows: sorted.sent.slice(0, input.maxOperations) };
    if (sorted.held.length + sorted.unseen.length === 0) break;
  }
  if (claimsOrderPull) {
    const pull = await reserveOrderPull(db, dependencies, {
      ...reservation,
      attemptId: `coa_${randomUUID()}`,
      oldestListingAt: selected.rows[0] ? timestamp(selected.rows[0].enqueued_at)! : undefined,
    });
    if (pull) return { ...reservation, operations: [pull] };
  }
  if (selected.rows.length === 0) return null;
  const operations: ClaimedSubjectOperation[] = [];
  for (const selectedRow of selected.rows) {
    // One connector executor must own the entire reservation. Manual batches are unchanged.
    if (capabilities && selectedRow.operation_kind !== selected.rows[0]!.operation_kind) continue;
    const attemptId = `coa_${randomUUID()}`;
    const sent = lowered.get(selectedRow.operation_id);
    const updated = await db.query<OperationRow>(
      `UPDATE channel_outbound_operations
             SET status = 'in-flight', revision = revision + 1, attempt_id = $2,
                 claim_generation = claim_generation + 1, claimant_kind = $3,
                 claim_owner_id = $4, reservation_id = $5, claimed_until = $6,
                 attempt_count = attempt_count + 1, first_claimed_at = COALESCE(first_claimed_at, $7),
                 last_rejection_code = CASE WHEN last_rejection_code = ANY($12::text[]) THEN NULL ELSE last_rejection_code END,
                 sent_payload = $9::jsonb, sent_payload_digest = $10::text,
                 sent_claim_generation = CASE WHEN $11 THEN claim_generation + 1 END,
                 no_raise_claim_generation = CASE WHEN $13 THEN claim_generation + 1 END
             WHERE operation_id = $1 AND status = 'pending' AND revision = $8
             RETURNING ${operationColumns}`,
      [
        selectedRow.operation_id,
        attemptId,
        input.claimant.claimantKind,
        input.claimant.claimantId,
        reservationId,
        leaseExpiresAt,
        reservedAt,
        selectedRow.revision,
        sent ? JSON.stringify(sent.payload) : null,
        sent?.digest ?? null,
        sent !== undefined,
        [heldRaiseReason, raiseRecheckReason],
        raisesWait,
      ],
    );
    const row = updated.rows[0];
    if (!row) throw new OutboundSyncError("stale-fence");
    operations.push({
      operationId: row.operation_id,
      attemptId: row.attempt_id!,
      claimGeneration: Number(row.claim_generation),
      connectionId: row.connection_id,
      providerIdentity: admission.providerIdentity,
      channelListingId: row.channel_listing_id,
      listingId: row.listing_id,
      operationKind: row.operation_kind,
      listingRevision: Number(row.listing_revision),
      desiredStateSequence: Number(row.source_desired_state_sequence),
      payload: (sent?.payload ?? row.payload) as never,
      payloadDigest: sent?.digest ?? row.payload_digest,
      sourceOccurredAt: timestamp(row.source_occurred_at)!,
      enqueuedAt: timestamp(row.enqueued_at)!,
    });
  }
  return { ...reservation, operations };
}

async function readConnection(
  db: PgQueryable,
  connectionId: string,
  lock: boolean,
): Promise<OutboundConnection | null> {
  const result = await db.query<ConnectionRow>(
    `SELECT connection_id, provider_key, environment, status
     FROM channel_connections
     WHERE connection_id = $1${lock ? " FOR SHARE" : ""}`,
    [connectionId],
  );
  const row = result.rows[0];
  return row
    ? {
        connectionId: row.connection_id,
        providerKey: row.provider_key,
        environment: row.environment,
        status: row.status,
      }
    : null;
}

function operationValues(operationId: string, input: EnqueueOutboundOperation, digest: string, enqueuedAt: string) {
  return [
    operationId,
    input.connectionId,
    input.channelListingId,
    input.listingId,
    input.operationKind,
    input.listingRevision,
    input.desiredStateSequence,
    JSON.stringify(input.payload),
    digest,
    enqueuedAt,
    input.envelope.sourceEventId,
    input.envelope.sourceStreamId,
    input.envelope.sourceStreamVersion,
    input.envelope.sourceGlobalPosition,
    input.desiredStateHash,
    input.envelope.sourceOccurredAt,
  ] as const;
}

function assertRepairReplay(
  row: OperationRow,
  input: EnqueueOutboundReconciliationRepair,
  expectedPayloadDigest: string,
): void {
  if (
    row.operation_origin !== "reconciliation-repair" ||
    row.connection_id !== input.connectionId ||
    row.channel_listing_id !== input.channelListingId ||
    row.listing_id !== input.listingId ||
    row.operation_kind !== input.operationKind ||
    Number(row.listing_revision) !== input.listingRevision ||
    Number(row.source_desired_state_sequence) !== input.desiredStateSequence ||
    row.source_desired_state_hash !== input.desiredStateHash ||
    row.payload_digest !== expectedPayloadDigest
  ) {
    throw new OutboundSyncError("stale-fence", "Reconciliation repair identity was reused with different input.");
  }
}

function deriveOperationId(input: EnqueueOutboundOperation): string {
  return `cop_${createHash("sha256")
    .update(`${input.connectionId}\0${input.channelListingId}\0${input.envelope.sourceEventId}`, "utf8")
    .digest("hex")
    .slice(0, 40)}`;
}

export function deriveOutboundRepushOperationId(
  input: Pick<EnqueueOutboundRepush, "connectionId" | "channelListingId" | "repushOperationId">,
): string {
  return `cop_${createHash("sha256")
    .update(`repush\0${input.connectionId}\0${input.channelListingId}\0${input.repushOperationId}`, "utf8")
    .digest("hex")
    .slice(0, 40)}`;
}

export function mapOperation(row: OperationRow): OutboundOperationRecord {
  return {
    operationId: row.operation_id,
    connectionId: row.connection_id,
    channelListingId: row.channel_listing_id,
    listingId: row.listing_id,
    operationKind: row.operation_kind,
    listingRevision: Number(row.listing_revision),
    sourceDesiredStateSequence: Number(row.source_desired_state_sequence),
    payload: row.payload as never,
    payloadDigest: row.payload_digest,
    status: row.status,
    revision: Number(row.revision),
    attemptId: row.attempt_id,
    claimGeneration: Number(row.claim_generation),
    claimantKind: row.claimant_kind,
    claimOwnerId: row.claim_owner_id,
    reservationId: row.reservation_id,
    claimedUntil: timestamp(row.claimed_until),
    attemptCount: Number(row.attempt_count),
    nextAttemptAt: timestamp(row.next_attempt_at)!,
    lastRejectionCode: row.last_rejection_code,
    terminalReason: row.terminal_reason,
    linkWriteState: row.link_write_state,
    sourceEventId: row.source_event_id,
    sourceStreamId: row.source_stream_id,
    sourceStreamVersion: Number(row.source_stream_version),
    sourceGlobalPosition: parseGlobalPosition(String(row.source_global_position)),
    sourceDesiredStateHash: row.source_desired_state_hash,
    sourceOccurredAt: timestamp(row.source_occurred_at)!,
    enqueuedAt: timestamp(row.enqueued_at)!,
    firstClaimedAt: timestamp(row.first_claimed_at),
    terminalAt: timestamp(row.terminal_at),
  };
}

function mapLane(row: LaneRow): OutboundOperationLane {
  return {
    connectionId: row.connection_id,
    channelListingId: row.channel_listing_id,
    generation: Number(row.generation),
    blockedOperationId: row.blocked_operation_id,
    blockedReason: row.blocked_reason,
    blockedAt: timestamp(row.blocked_at),
    clearedAt: timestamp(row.cleared_at),
    revision: Number(row.revision),
  };
}

function timestamp(value: Date | string | null): string | null {
  return value instanceof Date ? value.toISOString() : value === null ? null : new Date(value).toISOString();
}

export const outboundOperationSqlColumns = operationColumns;
export const mapOutboundOperationRow = mapOperation;
