import type {
  BoundClaimedReservationRun,
  ClaimedOperationOutcome,
  ClaimedReservationRunSettlementPort,
} from "../../outbound-sync/domain/contracts";
import { OutboundSyncError } from "../../outbound-sync/domain/contracts";
import { canonicalJson } from "../../outbound-sync/domain/validation";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable, PostgresEventStore } from "@chase-sets/event-core-postgres";
import { assertChannelSyncRunSettlement, deriveClaimedOperationOutcomes } from "../domain/lifecycle";
import { channelSyncRunEventCodec } from "../domain/codec";
import { ChannelSyncRunError, type ChannelSyncRun, type ChannelSyncRunTransitionedEvent } from "../domain/contracts";
import { projectChannelSyncRunTransitioned } from "../read-model/projection";
import { readChannelSyncRunByReservation } from "../read-model/queries";

export function createTcgplayerClaimedReservationRunSettlementPort(
  eventStore: Pick<PostgresEventStore, "appendToStreamInTransaction">,
): ClaimedReservationRunSettlementPort {
  return {
    lockBoundRun: async (transaction, input) => {
      const runProjection: PgQueryable = transaction;
      const run = await readChannelSyncRunByReservation(runProjection, input.reservationId, true);
      if (!run) return null;
      if (input.runId !== undefined && run.runId !== input.runId) return null;
      if (input.expectedRunRevision !== undefined && run.revision !== input.expectedRunRevision) return null;
      return toBoundRun(run);
    },
    settleBoundRun: async (transaction, input) => {
      const runProjection: PgQueryable = transaction;
      const run = await readChannelSyncRunByReservation(runProjection, input.reservationId, true);
      if (
        !run ||
        run.runId !== input.runId ||
        run.revision !== input.expectedRunRevision ||
        run.state !== input.fromState
      ) {
        throw new Error("Channel Sync Run settlement fence is stale.");
      }
      try {
        assertChannelSyncRunSettlement(run, input, {
          leaseExpired: Date.now() >= Date.parse(run.leaseExpiresAt),
        });
      } catch (error) {
        if (!(error instanceof ChannelSyncRunError)) throw error;
        throw new OutboundSyncError("invalid-input", "Channel Sync Run settlement evidence is invalid.");
      }
      const settledRun: ChannelSyncRun = {
        ...run,
        state: input.toState,
        verificationSnapshotId: input.verificationSnapshotId ?? run.verificationSnapshotId,
        verificationSnapshotGeneration: input.verificationSnapshotGeneration ?? run.verificationSnapshotGeneration,
        uploadAttemptedAt: input.uploadAttemptedAt ?? run.uploadAttemptedAt,
        uploadFileName: input.uploadFileName ?? run.uploadFileName,
        importSummary: input.importSummary ?? run.importSummary,
        stagedReadback: input.stagedReadback ?? run.stagedReadback,
        ...(run.liveMove
          ? { liveMove: { ...run.liveMove, liveReadback: input.liveReadback ?? run.liveMove.liveReadback } }
          : {}),
      };
      if (!sameOutcomes(deriveClaimedOperationOutcomes(settledRun), input.outcomes)) {
        throw new Error("Channel Sync Run settlement outcomes do not match its immutable member partition.");
      }
      const event: ChannelSyncRunTransitionedEvent = {
        type: "channels.tcgplayer-sync-run.transitioned",
        data: {
          runId: input.runId,
          reservationId: input.reservationId,
          expectedRevision: input.expectedRunRevision,
          fromState: input.fromState,
          toState: input.toState,
          verificationSnapshotId: input.verificationSnapshotId,
          verificationSnapshotGeneration: input.verificationSnapshotGeneration,
          uploadAttemptedAt: input.uploadAttemptedAt,
          uploadFileName: input.uploadFileName,
          importSummary: input.importSummary,
          stagedReadback: input.stagedReadback,
          ...(input.liveReadback !== undefined ? { liveReadback: input.liveReadback } : {}),
        },
      };
      const stored = await eventStore.appendToStreamInTransaction(transaction, {
        streamId: `channels.tcgplayer-sync-run-${input.runId}`,
        expectedVersion: input.expectedRunRevision + 1,
        wakeSourceContextName: "channels",
        context: input.context ?? (await readRunOriginContext(transaction, input.runId)),
        events: [channelSyncRunEventCodec.encode(event)],
      });
      const receipt = stored[0];
      if (!receipt || stored.length !== 1) throw new Error("Channel Sync Run settlement append returned no receipt.");
      await projectChannelSyncRunTransitioned(transaction, event.data, receipt.streamVersion, receipt.recordedAt);
    },
  };
}

function toBoundRun(run: ChannelSyncRun): BoundClaimedReservationRun {
  return {
    runId: run.runId,
    revision: run.revision,
    reservationId: run.reservationId,
    state: terminalOrCurrent(run.state),
    submitMayHaveOccurred: run.state === "awaiting-verification" || run.state === "awaiting-live-verification",
    uploadAttemptedAt: run.uploadAttemptedAt,
    claimant: run.claimant,
    outcomes: deriveClaimedOperationOutcomesForSettlement(run),
  };
}

function sameOutcomes(
  expected: readonly ClaimedOperationOutcome[],
  actual: readonly ClaimedOperationOutcome[],
): boolean {
  if (expected.length !== actual.length) return false;
  const actualByOperation = new Map(actual.map((outcome) => [outcome.operationId, outcome]));
  return (
    actualByOperation.size === actual.length &&
    expected.every((outcome) => {
      const actualOutcome = actualByOperation.get(outcome.operationId);
      return actualOutcome !== undefined && canonicalJson(outcome) === canonicalJson(actualOutcome);
    })
  );
}

async function readRunOriginContext(db: PgQueryable, runId: string): Promise<EventStoreContext> {
  const result = await db.query<{
    tenant_id: string;
    performed_by_user_id: string;
    for_account_id: string;
    trace_id: string | null;
    span_id: string | null;
    parent_span_id: string | null;
    trace_state: string | null;
  }>(
    `SELECT event.tenant_id,event.performed_by_user_id,event.for_account_id,
            event.trace_id,event.span_id,event.parent_span_id,event.trace_state
     FROM event_store_events AS event
     WHERE event.stream_id=$1
       AND event.event_type IN ('channels.tcgplayer-sync-run.composed','channels.tcgplayer-sync-run.connector-bound')
     ORDER BY event.stream_version
     LIMIT 1`,
    [`channels.tcgplayer-sync-run-${runId}`],
  );
  const row = result.rows[0];
  if (!row) throw new Error("Channel Sync Run origin context is unavailable.");
  const trace =
    row.trace_id || row.span_id || row.parent_span_id || row.trace_state
      ? {
          ...(row.trace_id ? { traceId: row.trace_id } : {}),
          ...(row.span_id ? { spanId: row.span_id } : {}),
          ...(row.parent_span_id ? { parentSpanId: row.parent_span_id } : {}),
          ...(row.trace_state ? { traceState: row.trace_state } : {}),
        }
      : undefined;
  return {
    tenantId: row.tenant_id,
    audit: { performedByUserId: row.performed_by_user_id, forAccountId: row.for_account_id },
    ...(trace ? { trace } : {}),
  } as EventStoreContext;
}

function deriveClaimedOperationOutcomesForSettlement(run: ChannelSyncRun) {
  if (run.state === "composed" || run.state === "claimed") {
    return deriveClaimedOperationOutcomes({ ...run, state: "abandoned" });
  }
  if (run.state === "awaiting-verification" || run.state === "awaiting-live-verification") {
    return deriveClaimedOperationOutcomes({ ...run, state: "application-unknown" });
  }
  return deriveClaimedOperationOutcomes(run);
}

function terminalOrCurrent(state: ChannelSyncRun["state"]): BoundClaimedReservationRun["state"] {
  if (
    state === "composed" ||
    state === "claimed" ||
    state === "awaiting-verification" ||
    state === "awaiting-live-verification"
  )
    return state;
  return "terminal";
}
