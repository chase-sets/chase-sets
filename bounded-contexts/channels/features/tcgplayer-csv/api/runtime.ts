import {
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
  type PostgresEventStore,
} from "@chase-sets/event-core-postgres";
import type { EventStore } from "@chase-sets/event-core/event-store";
import { createProjectionHandlerSet, type ProjectionHandlerSet } from "@chase-sets/event-core/projector";
import type { EventStoreContext, ExpectedStreamVersion, StoredEvent } from "@chase-sets/event-core/storage";
import type { ChannelProviderRegistry } from "../../publication-port/domain/contracts";
import type { ClaimedOperationClaimant, OutboundSyncServices } from "../../outbound-sync/domain/contracts";
import type { ChannelCompositionProfileRegistry } from "../../listing-composition/domain/contracts";
import {
  composeTcgplayerReservation,
  hasNothingToSend,
  linkedTcgplayerExternalKeys,
  tcgplayerExternalListingId,
  type ComposedTcgplayerReservation,
} from "../domain/composition";
import { parseTcgplayerFullExportWithDiagnostics } from "../domain/csv";
import {
  ChannelSyncRunError,
  tcgplayerLocalSnapshotRowCeiling,
  type ChannelExportSchemaPin,
  type ChannelInventorySnapshot,
  type ChannelSyncRun,
  type ChannelSyncRunEvent,
  type ManualClaimLeasePolicySnapshot,
  type ParsedTcgplayerExport,
  type TcgplayerExportIngestLimits,
  type TcgplayerExportParseResult,
  type TcgplayerImportSummary,
} from "../domain/contracts";
import { channelSyncRunEventCodec } from "../domain/codec";
import {
  applicationMatchesSnapshot,
  applicationMatchesImportSummary,
  decideChannelSyncRunTransition,
  assertChannelSyncRunMoveAdmission,
  deriveClaimedOperationOutcomes,
  isChannelSyncRunTerminalState,
} from "../domain/lifecycle";
import { isTcgplayerStagedImportReadbackVerdict } from "../../connector-client/domain/tcgplayer-staged-import-readback-verdict";
import {
  assertBoundedText,
  assertClosedRecord,
  assertManualClaimLeasePolicySnapshot,
  assertSafeInteger,
  assertTcgplayerImportSummary,
  assertTimezoneInstant,
} from "../domain/validation";
import {
  bindConnectorReadbackRun as composeConnectorReadbackRun,
  connectorReadbackRunDigest,
  connectorReadbackRunId,
  decodeConnectorReadbackRunBinding,
} from "../domain/connector-readback-run";
import { stagedLeftoverMaxUploads, stagedLeftoversOf } from "../../connector-feed/domain/staged-live-basis";
import {
  lockConnectorReadbackRunOperations,
  readStagedUploads,
  readChannelSyncRunByReservation,
  readLatestSnapshotRows,
  readRun,
  readSnapshotRowsById,
  readTcgplayerExternalListingIds,
  type ReadLatestSnapshotRowsInput,
} from "../read-model/queries";
import {
  buildTcgplayerCsvProjectionHandlers,
  projectChannelSyncRunComposed,
  projectChannelSyncRunMoveAdmitted,
  projectChannelSyncRunTransitioned,
} from "../read-model/projection";

export type TcgplayerCsvRuntimeDependencies = Readonly<{
  db: PgTransactionalPool;
  eventStore: EventStore;
  transactionalEventStore: Pick<PostgresEventStore, "appendToStreamInTransaction">;
  outboundSync: Pick<
    OutboundSyncServices,
    "reserveClaimedOutboundOperationsInTransaction" | "reportClaimedOperationOutcomes"
  >;
  providerRegistry: ChannelProviderRegistry;
  compositionProfiles: ChannelCompositionProfileRegistry;
}>;

export interface TcgplayerCsvServices {
  ingestTcgplayerExportSnapshot(
    input: IngestTcgplayerExportSnapshotInput,
  ): Promise<TcgplayerExportParseResult & Readonly<{ snapshot?: ChannelInventorySnapshot }>>;
  composeTcgplayerSyncRun(
    input: ComposeTcgplayerSyncRunInput,
    context: EventStoreContext,
  ): Promise<Readonly<{ run: ChannelSyncRun; composition: ComposedTcgplayerReservation }> | null>;
  /**
   * Binds a connector-composed Staged run on the caller's connector authority transaction, before the
   * extension's first write. A replay of the same binding returns the same run.
   */
  bindConnectorReadbackRun(
    db: PgQueryable,
    input: Readonly<{
      connectionId: string;
      reservationId: string;
      claimant: ClaimedOperationClaimant;
      binding: unknown;
      boundAt: string;
    }>,
    context: EventStoreContext,
  ): Promise<ChannelSyncRun>;
  /**
   * Journals a bound connector-readback run's one Live move on the caller's connector authority
   * transaction, after its Staged readback proved the upload and before the extension sends the move.
   * It rechecks every member's claim and desired state, so a sale or stock change since the bind refuses
   * the move. A second admission for the same run always refuses. Issue: https://github.com/chase-sets/chase-sets/issues/12495
   */
  admitConnectorReadbackMove(
    db: PgQueryable,
    input: Readonly<{
      connectionId: string;
      reservationId: string;
      claimant: ClaimedOperationClaimant;
      runId: string;
      stagedReadback: unknown;
      admittedAt: string;
    }>,
    context: EventStoreContext,
  ): Promise<ChannelSyncRun>;
  claimRun(input: RunFenceInput, context: EventStoreContext): Promise<ChannelSyncRun>;
  releaseRun(input: RunFenceInput, context: EventStoreContext): Promise<ChannelSyncRun>;
  recordUploadAttempt(
    input: RunFenceInput & Readonly<{ uploadAttemptedAt: string; fileName: string }>,
    context: EventStoreContext,
  ): Promise<ChannelSyncRun>;
  recordValidationCancellation(input: RunFenceInput, context: EventStoreContext): Promise<ChannelSyncRun>;
  verifyRun(
    input: RunFenceInput & Readonly<{ verificationSnapshotId: string; importSummary: TcgplayerImportSummary }>,
    context: EventStoreContext,
  ): Promise<ChannelSyncRun>;
  supersedeRun(input: RunFenceInput, context: EventStoreContext): Promise<ChannelSyncRun>;
  observeNewerBasis(input: RunFenceInput, context: EventStoreContext): Promise<ChannelSyncRun>;
  settleReservationLeaseExpiry(input: RunFenceInput): Promise<ChannelSyncRun>;
  /** Ends a composed run that has no row to send now, as it would end when its lease runs out. */
  endRunWithNothingToSend(input: RunFenceInput, context: EventStoreContext): Promise<ChannelSyncRun>;
  readLatestSnapshotRows(input: ReadLatestSnapshotRowsInput): ReturnType<typeof readLatestSnapshotRows>;
  readRun(runId: string): ReturnType<typeof readRun>;
  projectors: readonly ProjectionHandlerSet[];
}

export type IngestTcgplayerExportSnapshotInput = Readonly<{
  snapshotId: string;
  connectionId: string;
  surface: "live" | "staged";
  csv: string;
  limits: TcgplayerExportIngestLimits;
  ingestedAt: string;
  capturedAt: string;
  capturedAtSource: "operator-declared" | "ingest";
}>;

export type PersistTcgplayerExportSnapshotInput = Readonly<{
  snapshotId: string;
  connectionId: string;
  surface: "live" | "staged";
  parsed: ParsedTcgplayerExport;
  ingestedAt: string;
  capturedAt: string;
  capturedAtSource: ChannelInventorySnapshot["capturedAtSource"];
}>;

export type ComposeTcgplayerSyncRunInput = Readonly<{
  runId: string;
  connectionId: string;
  claimant: Readonly<{ claimantKind: "connector" | "manual"; claimantId: string }>;
  leaseMs: number;
  manualClaimLeasePolicySnapshot: ManualClaimLeasePolicySnapshot | null;
  resolvedPolicy: Readonly<{ maxRowsPerBatch: number }>;
  composedAt: string;
}>;

export type RunFenceInput = Readonly<{ runId: string; expectedRevision: number }>;

export function createTcgplayerCsvRuntime(dependencies: TcgplayerCsvRuntimeDependencies): TcgplayerCsvServices {
  const projectors = [
    createProjectionHandlerSet({
      projectionName: "tcgplayer-csv-projection",
      handlers: buildTcgplayerCsvProjectionHandlers(dependencies.db),
      streamPrefixes: ["channels.tcgplayer-sync-run-"],
    }),
  ];
  const ingestTcgplayerExportSnapshot = async (
    input: IngestTcgplayerExportSnapshotInput,
  ): Promise<TcgplayerExportParseResult & Readonly<{ snapshot?: ChannelInventorySnapshot }>> => {
    assertClosedRecord(
      input,
      ["snapshotId", "connectionId", "surface", "csv", "limits", "ingestedAt", "capturedAt", "capturedAtSource"],
      "ingest snapshot input",
    );
    assertBoundedText(input.snapshotId, "snapshotId");
    assertBoundedText(input.connectionId, "connectionId");
    if (input.surface !== "live" && input.surface !== "staged") throw new Error("Snapshot surface is invalid.");
    if (typeof input.csv !== "string") throw new Error("Snapshot csv is invalid.");
    assertTimezoneInstant(input.ingestedAt, "ingestedAt");
    assertTimezoneInstant(input.capturedAt, "capturedAt");
    if (input.capturedAtSource !== "operator-declared" && input.capturedAtSource !== "ingest") {
      throw new Error("capturedAtSource is invalid.");
    }
    const existingPin = input.surface === "staged" ? await readSchemaPin(dependencies.db, input.connectionId) : null;
    const read = parseTcgplayerFullExportWithDiagnostics(
      { csv: input.csv, surface: input.surface, pinnedSchema: existingPin },
      input.limits,
    );
    if (!("parsed" in read)) return read;
    const { parsed, customListings } = read;
    const snapshot = await withPgTransaction(dependencies.db, async (db) => {
      const persisted = await persistTcgplayerExportSnapshot(db, {
        snapshotId: input.snapshotId,
        connectionId: input.connectionId,
        surface: input.surface,
        parsed: input.surface === "live" ? { ...parsed, customListings } : parsed,
        ingestedAt: input.ingestedAt,
        capturedAt: input.capturedAt,
        capturedAtSource: input.capturedAtSource,
      });
      if (!persisted) throw new Error("Snapshot id already exists or the connection has ended.");
      return persisted;
    });
    return { ...parsed, snapshot };
  };

  const composeTcgplayerSyncRun = async (
    input: ComposeTcgplayerSyncRunInput,
    context: EventStoreContext,
  ): Promise<Readonly<{ run: ChannelSyncRun; composition: ComposedTcgplayerReservation }> | null> => {
    validateComposeInput(input);
    // A transaction-scoped lock stays on the composing transaction's backend under PgBouncer transaction pooling;
    // the committed composed run then refuses later compositions as outstanding.
    return withPgTransaction(dependencies.db, async (db) => {
      await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`tcgplayer-run:${input.connectionId}`]);
      const outstanding = await db.query(
        "SELECT 1 FROM channel_sync_runs WHERE connection_id=$1 AND state IN ('composed','claimed','awaiting-verification') LIMIT 1",
        [input.connectionId],
      );
      if (outstanding.rows.length > 0) throw new ChannelSyncRunError("run-outstanding");
      // Proves the basis before reserving work, without loading the seller's whole inventory.
      const basis = await readLatestSnapshotRows(db, {
        connectionId: input.connectionId,
        surface: "staged",
        maxRows: tcgplayerLocalSnapshotRowCeiling,
        externalKeys: [],
      });
      if (!basis) throw new ChannelSyncRunError("staged-basis-unavailable");
      if (basis.membershipCompleteness.kind !== "complete") {
        throw new ChannelSyncRunError("staged-basis-unavailable", "Staged basis membership is incomplete.");
      }
      await assertFreshBasis(db, input.connectionId, basis.snapshot.snapshotGeneration);
      const identity = {
        providerKey: "tcgplayer",
        environment: await readEnvironment(db, input.connectionId),
      } as const;
      const provider = dependencies.providerRegistry.get(identity);
      if (!provider || provider.publication?.execution !== "claimed")
        throw new Error("TCGplayer claimed provider is not registered.");
      const profile = dependencies.compositionProfiles.get(identity);
      if (!profile) throw new Error("TCGplayer composition profile is not registered.");
      const reservation = await dependencies.outboundSync.reserveClaimedOutboundOperationsInTransaction(
        {
          purpose: "listing-composition",
          registry: dependencies.providerRegistry,
          connectionId: input.connectionId,
          claimant: input.claimant,
          maxOperations: input.resolvedPolicy.maxRowsPerBatch,
          leaseMs: input.leaseMs,
        },
        db,
      );
      if (!reservation) return null;
      const externalListingIds = await readTcgplayerExternalListingIds(db, {
        connectionId: input.connectionId,
        channelListingIds: reservation.operations.map((operation) => operation.channelListingId),
      });
      const linkedBasis = await readSnapshotRowsById(db, {
        snapshotId: basis.snapshot.snapshotId,
        maxRows: tcgplayerLocalSnapshotRowCeiling,
        externalKeys: linkedTcgplayerExternalKeys(externalListingIds.values()),
      });
      if (linkedBasis?.membershipCompleteness.kind !== "complete") {
        throw new ChannelSyncRunError("staged-basis-unavailable", "Staged basis membership is incomplete.");
      }
      const pin = await readSchemaPin(db, input.connectionId);
      if (!pin) throw new ChannelSyncRunError("staged-basis-unavailable", "Staged schema is not pinned.");
      const composition = composeTcgplayerReservation({
        runId: input.runId,
        reservation,
        basisSnapshotId: basis.snapshot.snapshotId,
        basisSnapshotGeneration: basis.snapshot.snapshotGeneration,
        basisRows: linkedBasis.rows,
        header: pin.header,
        externalListingIds,
        profile,
        maxRowsPerBatch: input.resolvedPolicy.maxRowsPerBatch,
      });
      const sequence = await readNextRunSequence(db, input.connectionId);
      const initialRun: ChannelSyncRun = {
        runId: input.runId,
        revision: 0,
        sequence,
        connectionId: input.connectionId,
        providerKey: "tcgplayer",
        reservationId: reservation.reservationId,
        claimant: reservation.claimant,
        leaseExpiresAt: reservation.leaseExpiresAt,
        manualClaimLeasePolicySnapshot: input.manualClaimLeasePolicySnapshot,
        state: "composed",
        basisKind: "snapshot",
        basisSnapshotId: basis.snapshot.snapshotId,
        basisSnapshotGeneration: basis.snapshot.snapshotGeneration,
        basisDigest: null,
        verificationSnapshotId: null,
        verificationSnapshotGeneration: null,
        uploadAttemptedAt: null,
        uploadFileName: null,
        importSummary: null,
        stagedReadback: null,
        createdAt: input.composedAt,
        updatedAt: input.composedAt,
        membershipCompleteness: { kind: "complete", total: composition.members.length },
        members: composition.members,
      };
      const event: ChannelSyncRunEvent = {
        type: "channels.tcgplayer-sync-run.composed",
        data: { run: initialRun, csvHeader: pin.header },
      };
      const stored = await dependencies.transactionalEventStore.appendToStreamInTransaction(db, {
        streamId: `channels.tcgplayer-sync-run-${input.runId}`,
        wakeSourceContextName: "channels",
        expectedVersion: "no_stream",
        context,
        events: [channelSyncRunEventCodec.encode(event)],
      });
      const committed = stored[0];
      if (!committed || stored.length !== 1) throw new Error("Channel Sync Run event append returned no receipt.");
      await projectChannelSyncRunComposed(db, event.data, committed.streamVersion);
      const run = await readRun(db, input.runId);
      if (!run) throw new Error("Projected Channel Sync Run was not readable.");
      return { run, composition };
    });
  };

  const transition = async (
    input: RunFenceInput,
    trigger: Parameters<typeof decideChannelSyncRunTransition>[1],
    context: EventStoreContext,
    options: Readonly<{
      verificationSnapshotId?: string;
      verificationMatched?: boolean;
      uploadAttemptedAt?: string;
      uploadFileName?: string;
      importSummary?: TcgplayerImportSummary;
    }> = {},
  ): Promise<ChannelSyncRun> => {
    assertRunFence(input);
    const current = await readRun(dependencies.db, input.runId);
    if (!current) throw new ChannelSyncRunError("unknown-run");
    if (current.revision !== input.expectedRevision) throw new ChannelSyncRunError("stale-fence");
    if (
      trigger === "report-upload-attempted" &&
      options.uploadAttemptedAt !== undefined &&
      Date.parse(options.uploadAttemptedAt) > Date.parse(current.leaseExpiresAt)
    ) {
      throw new ChannelSyncRunError("stale-fence", "Upload attempt occurred after the claimed lease expired.");
    }
    const nextState = decideChannelSyncRunTransition(current.state, trigger, options);
    const verificationSnapshotGeneration = options.verificationSnapshotId
      ? await readSnapshotGeneration(dependencies.db, options.verificationSnapshotId)
      : null;
    const event: ChannelSyncRunEvent = {
      type: "channels.tcgplayer-sync-run.transitioned",
      data: {
        runId: current.runId,
        reservationId: current.reservationId,
        expectedRevision: current.revision,
        fromState: current.state,
        toState: nextState,
        verificationSnapshotId: options.verificationSnapshotId ?? null,
        verificationSnapshotGeneration,
        uploadAttemptedAt: options.uploadAttemptedAt ?? null,
        uploadFileName: options.uploadFileName ?? null,
        importSummary: options.importSummary ?? null,
        stagedReadback: null,
      },
    };
    if (isChannelSyncRunTerminalState(nextState)) {
      const settledRun: ChannelSyncRun = {
        ...current,
        state: nextState,
        verificationSnapshotId: options.verificationSnapshotId ?? current.verificationSnapshotId,
        verificationSnapshotGeneration: verificationSnapshotGeneration ?? current.verificationSnapshotGeneration,
        uploadAttemptedAt: options.uploadAttemptedAt ?? current.uploadAttemptedAt,
        uploadFileName: options.uploadFileName ?? current.uploadFileName,
        importSummary: options.importSummary ?? current.importSummary,
      };
      await reportTerminalRun(dependencies, settledRun, event.data, context);
      const committed = await readRun(dependencies.db, input.runId);
      if (!committed) throw new ChannelSyncRunError("unknown-run");
      return committed;
    }
    const stored = await appendRunEvent(dependencies.eventStore, current.runId, current.revision + 1, event, context);
    await withPgTransaction(dependencies.db, (db) =>
      projectChannelSyncRunTransitioned(db, event.data, stored.streamVersion, stored.recordedAt),
    );
    const run = await readRun(dependencies.db, input.runId);
    if (!run) throw new ChannelSyncRunError("unknown-run");
    return run;
  };

  const bindConnectorReadbackRun: TcgplayerCsvServices["bindConnectorReadbackRun"] = async (db, input, context) => {
    const binding = decodeConnectorReadbackRunBinding(input.binding);
    if (input.claimant.claimantKind !== "connector") throw new ChannelSyncRunError("stale-fence");
    assertTimezoneInstant(input.boundAt, "boundAt");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`tcgplayer-run:${input.connectionId}`]);
    const existing = await readChannelSyncRunByReservation(db, input.reservationId, true);
    if (existing) {
      // Only an identical replay of a run still awaiting its settlement is answered; anything else
      // already bound or settled this reservation. The replayed binding must digest to the bound run,
      // not merely name its digest.
      if (
        existing.state === "awaiting-verification" &&
        existing.runId === connectorReadbackRunId(binding.batchDigest) &&
        existing.basisKind === "connector-readback" &&
        existing.basisDigest === binding.batchDigest &&
        existing.connectionId === input.connectionId &&
        existing.claimant.claimantId === input.claimant.claimantId &&
        (await connectorReadbackRunDigest({
          connectionId: input.connectionId,
          reservationId: input.reservationId,
          pairingId: input.claimant.claimantId,
          binding,
        })) === existing.basisDigest
      )
        return existing;
      throw new ChannelSyncRunError("stale-fence");
    }
    const outstanding = await db.query(
      "SELECT 1 FROM channel_sync_runs WHERE connection_id=$1 AND state IN ('composed','claimed','awaiting-verification','awaiting-live-verification') LIMIT 1",
      [input.connectionId],
    );
    if (outstanding.rows.length > 0) throw new ChannelSyncRunError("run-outstanding");
    const operations = await lockConnectorReadbackRunOperations(db, {
      reservationId: input.reservationId,
      connectionId: input.connectionId,
      pairingId: input.claimant.claimantId,
      at: input.boundAt,
    });
    if (!operations) throw new ChannelSyncRunError("stale-fence");
    const uploads = await readStagedUploads(db, {
      connectionId: input.connectionId,
      listings: operations,
      perListing: stagedLeftoverMaxUploads,
    });
    const bound = await composeConnectorReadbackRun({
      connectionId: input.connectionId,
      reservationId: input.reservationId,
      claimant: input.claimant,
      binding,
      operations,
      leftovers: new Map([...uploads].map(([listing, own]) => [listing, stagedLeftoversOf(own)])),
      sequence: await readNextRunSequence(db, input.connectionId),
      boundAt: input.boundAt,
    });
    const event: ChannelSyncRunEvent = { type: "channels.tcgplayer-sync-run.connector-bound", data: bound };
    const stored = await dependencies.transactionalEventStore.appendToStreamInTransaction(db, {
      streamId: `channels.tcgplayer-sync-run-${bound.run.runId}`,
      wakeSourceContextName: "channels",
      expectedVersion: "no_stream",
      context,
      events: [channelSyncRunEventCodec.encode(event)],
    });
    const committed = stored[0];
    if (!committed || stored.length !== 1) throw new Error("Channel Sync Run event append returned no receipt.");
    await projectChannelSyncRunComposed(db, bound, committed.streamVersion);
    const run = await readRun(db, bound.run.runId);
    if (!run) throw new Error("Projected Channel Sync Run was not readable.");
    return run;
  };

  const admitConnectorReadbackMove: TcgplayerCsvServices["admitConnectorReadbackMove"] = async (db, input, context) => {
    if (input.claimant.claimantKind !== "connector") throw new ChannelSyncRunError("stale-fence");
    assertTimezoneInstant(input.admittedAt, "admittedAt");
    await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`tcgplayer-run:${input.connectionId}`]);
    const run = await readChannelSyncRunByReservation(db, input.reservationId, true);
    if (
      !run ||
      run.runId !== input.runId ||
      run.connectionId !== input.connectionId ||
      run.claimant.claimantKind !== "connector" ||
      run.claimant.claimantId !== input.claimant.claimantId ||
      run.state !== "awaiting-verification"
    )
      throw new ChannelSyncRunError("stale-fence");
    try {
      assertChannelSyncRunMoveAdmission(run, {
        stagedReadback: input.stagedReadback,
        moveAttemptedAt: input.admittedAt,
      });
    } catch (error) {
      if (!(error instanceof ChannelSyncRunError)) throw error;
      throw new ChannelSyncRunError(
        isTcgplayerStagedImportReadbackVerdict(input.stagedReadback) && input.stagedReadback.kind === "applied"
          ? "stale-fence"
          : "invalid-input",
      );
    }
    // The sale and stock recheck: each member is still claimed by this reservation for the same desire,
    // and the seller's publication link still names that desire. A newer desire refuses the move.
    const operations = await lockConnectorReadbackRunOperations(db, {
      reservationId: input.reservationId,
      connectionId: input.connectionId,
      pairingId: input.claimant.claimantId,
      at: input.admittedAt,
    });
    const byOperation = new Map((operations ?? []).map((operation) => [operation.operationId, operation]));
    if (
      !operations ||
      byOperation.size !== run.members.length ||
      run.members.some((member) => {
        const operation = byOperation.get(member.operationId);
        return (
          member.memberKind === "refused" ||
          !operation ||
          operation.attemptId !== member.attemptId ||
          operation.claimGeneration !== member.claimGeneration ||
          operation.desiredStateSequence !== member.desiredStateSequence ||
          operation.payloadDigest !== member.payloadDigest ||
          operation.listingRevision !== member.listingRevision ||
          operation.externalListingId !== tcgplayerExternalListingId(member.externalKey, member.conditionText)
        );
      })
    )
      throw new ChannelSyncRunError("stale-fence");
    const stagedReadback = input.stagedReadback as Extract<ChannelSyncRun["stagedReadback"], { kind: "applied" }>;
    const event: ChannelSyncRunEvent = {
      type: "channels.tcgplayer-sync-run.move-admitted",
      data: {
        runId: run.runId,
        reservationId: run.reservationId,
        expectedRevision: run.revision,
        stagedReadback,
        moveAttemptedAt: input.admittedAt,
      },
    };
    const stored = await dependencies.transactionalEventStore.appendToStreamInTransaction(db, {
      streamId: `channels.tcgplayer-sync-run-${run.runId}`,
      wakeSourceContextName: "channels",
      expectedVersion: run.revision + 1,
      context,
      events: [channelSyncRunEventCodec.encode(event)],
    });
    const committed = stored[0];
    if (!committed || stored.length !== 1) throw new Error("Channel Sync Run event append returned no receipt.");
    await projectChannelSyncRunMoveAdmitted(db, event.data, committed.streamVersion, committed.recordedAt);
    const admitted = await readRun(db, run.runId);
    if (!admitted) throw new Error("Projected Channel Sync Run was not readable.");
    return admitted;
  };

  return {
    ingestTcgplayerExportSnapshot,
    composeTcgplayerSyncRun,
    bindConnectorReadbackRun,
    admitConnectorReadbackMove,
    claimRun: (input, context) => {
      assertClosedRecord(input, ["runId", "expectedRevision"], "claim run input");
      return transition(input, "claim", context);
    },
    releaseRun: (input, context) => {
      assertClosedRecord(input, ["runId", "expectedRevision"], "release run input");
      return transition(input, "release", context);
    },
    recordUploadAttempt: (input, context) => {
      assertClosedRecord(input, ["runId", "expectedRevision", "uploadAttemptedAt", "fileName"], "upload attempt input");
      assertTimezoneInstant(input.uploadAttemptedAt, "uploadAttemptedAt");
      assertBoundedText(input.fileName, "upload fileName", 256);
      return transition(input, "report-upload-attempted", context, {
        uploadAttemptedAt: input.uploadAttemptedAt,
        uploadFileName: input.fileName,
      });
    },
    recordValidationCancellation: (input, context) => {
      assertClosedRecord(input, ["runId", "expectedRevision"], "validation cancellation input");
      return transition(input, "report-validation-cancelled", context);
    },
    verifyRun: async (input, context) => {
      assertRunFence(input);
      assertClosedRecord(
        input,
        ["runId", "expectedRevision", "verificationSnapshotId", "importSummary"],
        "verify run input",
      );
      assertBoundedText(input.verificationSnapshotId, "verificationSnapshotId");
      assertTcgplayerImportSummary(input.importSummary);
      const run = await readRun(dependencies.db, input.runId);
      if (!run) throw new ChannelSyncRunError("unknown-run");
      if (run.claimant.claimantKind !== "manual") throw new ChannelSyncRunError("illegal-transition");
      const verification = await readSnapshotById(dependencies.db, input.verificationSnapshotId);
      if (
        !verification ||
        verification.snapshot.surface !== "staged" ||
        verification.snapshot.connectionId !== run.connectionId
      ) {
        throw new ChannelSyncRunError("staged-basis-unavailable");
      }
      if (verification.membershipCompleteness.kind !== "complete") {
        throw new ChannelSyncRunError("staged-basis-unavailable", "Verification snapshot membership is incomplete.");
      }
      const matched =
        applicationMatchesSnapshot(run, {
          snapshotGeneration: verification.snapshot.snapshotGeneration,
          rows: verification.rows,
        }) && applicationMatchesImportSummary(run, input.importSummary);
      return transition(input, "verify", context, {
        verificationSnapshotId: input.verificationSnapshotId,
        verificationMatched: matched,
        importSummary: input.importSummary,
      });
    },
    supersedeRun: (input, context) => {
      assertClosedRecord(input, ["runId", "expectedRevision"], "supersede run input");
      return transition(input, "supersede", context);
    },
    observeNewerBasis: (input, context) => {
      assertClosedRecord(input, ["runId", "expectedRevision"], "newer basis input");
      return transition(input, "observe-newer-basis", context);
    },
    endRunWithNothingToSend: async (input, context) => {
      assertClosedRecord(input, ["runId", "expectedRevision"], "nothing to send input");
      assertRunFence(input);
      const run = await readRun(dependencies.db, input.runId);
      if (!run) throw new ChannelSyncRunError("unknown-run");
      if (run.state !== "composed" || !hasNothingToSend(run)) throw new ChannelSyncRunError("illegal-transition");
      return transition(input, "reservation-lease-expired", context);
    },
    settleReservationLeaseExpiry: async (input) => {
      assertClosedRecord(input, ["runId", "expectedRevision"], "lease expiry input");
      assertRunFence(input);
      const run = await readRun(dependencies.db, input.runId);
      if (!run) throw new ChannelSyncRunError("unknown-run");
      if (run.revision !== input.expectedRevision) throw new ChannelSyncRunError("stale-fence");
      if (isChannelSyncRunTerminalState(run.state)) throw new ChannelSyncRunError("terminal");
      // The run law decides: a run that may have written (either awaiting state) is unknown, never abandoned.
      const terminalState = decideChannelSyncRunTransition(run.state, "reservation-lease-expired");
      if (terminalState !== "application-unknown" && terminalState !== "abandoned") {
        throw new ChannelSyncRunError("illegal-transition");
      }
      const settled = { ...run, state: terminalState };
      await dependencies.outboundSync.reportClaimedOperationOutcomes({
        reservationId: run.reservationId,
        claimant: run.claimant,
        outcomes: deriveClaimedOperationOutcomes(settled),
        runSettlement: {
          runId: run.runId,
          expectedRunRevision: run.revision,
          fromState: run.state,
          toState: terminalState,
          verificationSnapshotId: null,
          verificationSnapshotGeneration: null,
          uploadAttemptedAt: null,
          uploadFileName: null,
          importSummary: null,
          stagedReadback: null,
          context: null,
        },
      });
      const result = await readRun(dependencies.db, run.runId);
      if (!result) throw new ChannelSyncRunError("unknown-run");
      return result;
    },
    readLatestSnapshotRows: (input) => readLatestSnapshotRows(dependencies.db, input),
    readRun: (runId) => readRun(dependencies.db, runId),
    projectors,
  };
}

/**
 * Persists one parsed export as one Channel Inventory Snapshot inside the caller's transaction.
 * Returns null, writing nothing, when a snapshot with this id already exists or the connection has ended.
 */
export async function persistTcgplayerExportSnapshot(
  db: PgQueryable,
  input: PersistTcgplayerExportSnapshotInput,
): Promise<ChannelInventorySnapshot | null> {
  assertClosedRecord(
    input,
    ["snapshotId", "connectionId", "surface", "parsed", "ingestedAt", "capturedAt", "capturedAtSource"],
    "persist snapshot input",
  );
  assertBoundedText(input.snapshotId, "snapshotId");
  assertBoundedText(input.connectionId, "connectionId");
  if (input.surface !== "live" && input.surface !== "staged") throw new Error("Snapshot surface is invalid.");
  if (input.parsed.kind !== "parsed" || input.parsed.surface !== input.surface)
    throw new Error("Parsed snapshot does not match its surface.");
  assertTimezoneInstant(input.ingestedAt, "ingestedAt");
  assertTimezoneInstant(input.capturedAt, "capturedAt");
  if (
    input.capturedAtSource !== "operator-declared" &&
    input.capturedAtSource !== "ingest" &&
    input.capturedAtSource !== "connector-captured"
  ) {
    throw new Error("capturedAtSource is invalid.");
  }
  if (input.capturedAtSource === "connector-captured" && input.surface !== "live")
    throw new Error("Only a Live snapshot can carry a connector-captured instant.");
  const parsed = input.parsed;
  const connectionStream = `channels.connection-${input.connectionId}`;
  const connectionEnded = async () =>
    (
      await db.query(
        "SELECT 1 FROM event_store_events WHERE stream_id=$1 AND event_type='channels.connection.disconnected' LIMIT 1",
        [connectionStream],
      )
    ).rows.length > 0;
  if (await connectionEnded()) return null;
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `tcgplayer-snapshot:${input.connectionId}:${input.surface}`,
  ]);
  const existing = await db.query("SELECT 1 FROM channel_inventory_snapshots WHERE snapshot_id=$1", [input.snapshotId]);
  if (existing.rows.length > 0) return null;
  const currentPin = input.surface === "staged" ? await readSchemaPin(db, input.connectionId, true) : null;
  if (currentPin && !sameHeader(currentPin.header, parsed.header))
    throw new Error("TCGplayer staged header drifted after parsing.");
  const generationResult = await db.query<{ next_generation: string | number }>(
    "SELECT coalesce(max(snapshot_generation),0)+1 AS next_generation FROM channel_inventory_snapshots WHERE connection_id=$1 AND surface=$2",
    [input.connectionId, input.surface],
  );
  const generationRow = generationResult.rows[0];
  if (!generationRow) throw new Error("Snapshot generation query returned no row.");
  const snapshotGeneration = Number(generationRow.next_generation);
  if (input.surface === "staged" && !currentPin) {
    await db.query(
      `INSERT INTO channel_export_schema_pins
       (connection_id,provider_key,surface,header,condition_column,pinned_from_snapshot_id,pinned_at)
       VALUES ($1,'tcgplayer','staged',$2::jsonb,$3,$4,$5)`,
      [input.connectionId, JSON.stringify(parsed.header), parsed.conditionColumn, input.snapshotId, input.ingestedAt],
    );
  }
  await db.query(
    `INSERT INTO channel_inventory_snapshots
     (snapshot_id,snapshot_generation,connection_id,provider_key,surface,parsed_row_count,completeness,ingested_at,captured_at,captured_at_source,custom_listings)
     VALUES ($1,$2,$3,'tcgplayer',$4,$5,'unverified',$6,$7,$8,$9::jsonb)`,
    [
      input.snapshotId,
      snapshotGeneration,
      input.connectionId,
      input.surface,
      parsed.parsedRowCount,
      input.ingestedAt,
      input.capturedAt,
      input.capturedAtSource,
      parsed.customListings ? JSON.stringify(parsed.customListings) : null,
    ],
  );
  await db.query(
    `INSERT INTO channel_inventory_snapshot_rows
     (snapshot_id,snapshot_generation,connection_id,provider_key,surface,external_key,condition_text,total_quantity,
      pending_quantity_delta,price_amount_text,price_amount_minor,currency,reference_columns,row_number,ingested_at,captured_at,captured_at_source)
     SELECT $1,$2,$3,'tcgplayer',$4,row.external_key,row.condition_text,row.total_quantity,
            row.pending_quantity_delta,row.price_amount_text,row.price_amount_minor,'USD',row.reference_columns,
            row.row_number,$6,$7,$8
     FROM jsonb_to_recordset($5::jsonb) AS row(
       external_key text,condition_text text,total_quantity integer,pending_quantity_delta integer,
       price_amount_text text,price_amount_minor bigint,reference_columns jsonb,row_number integer
     )`,
    [
      input.snapshotId,
      snapshotGeneration,
      input.connectionId,
      input.surface,
      JSON.stringify(
        parsed.rows.map((row) => ({
          external_key: row.externalKey,
          condition_text: row.conditionText,
          total_quantity: row.totalQuantity,
          pending_quantity_delta: row.pendingQuantityDelta,
          price_amount_text: row.priceAmountText,
          price_amount_minor: row.priceAmountMinor,
          reference_columns: row.referenceColumns,
          row_number: row.rowNumber,
        })),
      ),
      input.ingestedAt,
      input.capturedAt,
      input.capturedAtSource,
    ],
  );
  // Disconnecting takes this lock too. Checked last so a large insert does not hold it, and thrown so nothing stays
  // behind the deletion that follows an account's closure.
  await db.query("SELECT 1 FROM event_store_streams WHERE stream_id=$1 FOR SHARE", [connectionStream]);
  if (await connectionEnded()) throw new Error("The connection ended while its snapshot was stored.");
  return {
    snapshotId: input.snapshotId,
    snapshotGeneration,
    connectionId: input.connectionId,
    providerKey: "tcgplayer",
    surface: input.surface,
    parsedRowCount: parsed.parsedRowCount,
    completeness: "unverified",
    ingestedAt: input.ingestedAt,
    capturedAt: input.capturedAt,
    capturedAtSource: input.capturedAtSource,
  };
}

function validateComposeInput(input: ComposeTcgplayerSyncRunInput): void {
  assertClosedRecord(
    input,
    ["runId", "connectionId", "claimant", "leaseMs", "manualClaimLeasePolicySnapshot", "resolvedPolicy", "composedAt"],
    "compose run input",
  );
  assertBoundedText(input.runId, "runId");
  assertBoundedText(input.connectionId, "connectionId");
  assertClosedRecord(input.claimant, ["claimantKind", "claimantId"], "claimant");
  if (input.claimant.claimantKind !== "connector" && input.claimant.claimantKind !== "manual") {
    throw new Error("Claimant kind is invalid.");
  }
  assertBoundedText(input.claimant.claimantId, "claimantId");
  assertClosedRecord(input.resolvedPolicy, ["maxRowsPerBatch"], "resolved batch policy");
  assertTimezoneInstant(input.composedAt, "composedAt");
  if (!Number.isSafeInteger(input.leaseMs) || input.leaseMs <= 0)
    throw new Error("leaseMs must be a positive safe integer.");
  if (
    !Number.isSafeInteger(input.resolvedPolicy.maxRowsPerBatch) ||
    input.resolvedPolicy.maxRowsPerBatch < 1 ||
    input.resolvedPolicy.maxRowsPerBatch > 1_000_000
  )
    throw new Error("Resolved batch policy is invalid.");
  if (input.claimant.claimantKind === "manual") {
    assertManualClaimLeasePolicySnapshot(input.manualClaimLeasePolicySnapshot);
    if (input.leaseMs !== input.manualClaimLeasePolicySnapshot.value.leaseMs)
      throw new Error("Manual leaseMs does not match its policy snapshot.");
  } else if (input.manualClaimLeasePolicySnapshot !== null) {
    throw new Error("Connector runs cannot carry a manual lease policy snapshot.");
  }
}

function assertRunFence(input: RunFenceInput): void {
  assertBoundedText(input.runId, "runId");
  assertSafeInteger(input.expectedRevision, 0, Number.MAX_SAFE_INTEGER, "expectedRevision");
}

async function readSchemaPin(
  db: PgQueryable,
  connectionId: string,
  lock = false,
): Promise<ChannelExportSchemaPin | null> {
  const result = await db.query<{
    connection_id: string;
    header: string[];
    condition_column: "present" | "absent";
    pinned_from_snapshot_id: string;
    pinned_at: string | Date;
  }>(
    `SELECT connection_id,header,condition_column,pinned_from_snapshot_id,pinned_at FROM channel_export_schema_pins WHERE connection_id=$1 AND provider_key='tcgplayer' AND surface='staged'${lock ? " FOR UPDATE" : ""}`,
    [connectionId],
  );
  const row = result.rows[0];
  return row
    ? {
        connectionId: row.connection_id,
        providerKey: "tcgplayer",
        surface: "staged",
        header: row.header,
        conditionColumn: row.condition_column,
        pinnedFromSnapshotId: row.pinned_from_snapshot_id,
        pinnedAt: row.pinned_at instanceof Date ? row.pinned_at.toISOString() : row.pinned_at,
      }
    : null;
}

async function assertFreshBasis(db: PgQueryable, connectionId: string, generation: number): Promise<void> {
  const result = await db.query<{ verification_snapshot_generation: string | number | null }>(
    `SELECT verification_snapshot_generation FROM channel_sync_runs
     WHERE connection_id=$1 AND state NOT IN ('composed','claimed','awaiting-verification')
       AND verification_snapshot_generation IS NOT NULL
     ORDER BY sequence DESC LIMIT 1`,
    [connectionId],
  );
  const fence = result.rows[0]?.verification_snapshot_generation;
  if (fence !== undefined && fence !== null && generation <= Number(fence))
    throw new ChannelSyncRunError("staged-basis-stale");
}

async function readEnvironment(db: PgQueryable, connectionId: string): Promise<"sandbox" | "production"> {
  const result = await db.query<{ environment: "sandbox" | "production" }>(
    "SELECT environment FROM channel_connections WHERE connection_id=$1 AND status='active'",
    [connectionId],
  );
  if (!result.rows[0]) throw new Error("Active Channel Connection is required.");
  return result.rows[0].environment;
}

async function readNextRunSequence(db: PgQueryable, connectionId: string): Promise<number> {
  const sequenceResult = await db.query<{ next_sequence: string | number }>(
    "SELECT coalesce(max(sequence),0)+1 AS next_sequence FROM channel_sync_runs WHERE connection_id=$1",
    [connectionId],
  );
  const sequenceRow = sequenceResult.rows[0];
  if (!sequenceRow) throw new Error("Run sequence query returned no row.");
  const sequence = Number(sequenceRow.next_sequence);
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Run sequence is invalid.");
  return sequence;
}

async function appendRunEvent(
  eventStore: EventStore,
  runId: string,
  expectedVersion: ExpectedStreamVersion,
  event: ChannelSyncRunEvent,
  context: EventStoreContext,
): Promise<StoredEvent> {
  const stored = await eventStore.appendToStream({
    streamId: `channels.tcgplayer-sync-run-${runId}`,
    wakeSourceContextName: "channels",
    expectedVersion,
    context,
    events: [channelSyncRunEventCodec.encode(event)],
  });
  const committed = stored[0];
  if (!committed || stored.length !== 1) throw new Error("Channel Sync Run event append returned no receipt.");
  return committed;
}

async function reportTerminalRun(
  dependencies: TcgplayerCsvRuntimeDependencies,
  run: ChannelSyncRun,
  transition: Extract<ChannelSyncRunEvent, { type: "channels.tcgplayer-sync-run.transitioned" }>["data"],
  context: EventStoreContext,
): Promise<void> {
  await dependencies.outboundSync.reportClaimedOperationOutcomes({
    reservationId: run.reservationId,
    claimant: run.claimant,
    outcomes: deriveClaimedOperationOutcomes(run),
    runSettlement: {
      runId: transition.runId,
      expectedRunRevision: transition.expectedRevision,
      fromState: transition.fromState as "composed" | "claimed" | "awaiting-verification",
      toState: transition.toState as Exclude<
        ChannelSyncRun["state"],
        "composed" | "claimed" | "awaiting-verification" | "awaiting-live-verification"
      >,
      verificationSnapshotId: transition.verificationSnapshotId,
      verificationSnapshotGeneration: transition.verificationSnapshotGeneration,
      uploadAttemptedAt: transition.uploadAttemptedAt,
      uploadFileName: transition.uploadFileName,
      importSummary: transition.importSummary,
      stagedReadback: null,
      context,
    },
  });
}

async function readSnapshotGeneration(db: PgQueryable, snapshotId: string): Promise<number> {
  const result = await db.query<{ snapshot_generation: string | number }>(
    "SELECT snapshot_generation FROM channel_inventory_snapshots WHERE snapshot_id=$1",
    [snapshotId],
  );
  if (!result.rows[0]) throw new ChannelSyncRunError("staged-basis-unavailable");
  return Number(result.rows[0].snapshot_generation);
}

async function readSnapshotById(
  db: PgQueryable,
  snapshotId: string,
): Promise<Awaited<ReturnType<typeof readLatestSnapshotRows>>> {
  return readSnapshotRowsById(db, { snapshotId, maxRows: tcgplayerLocalSnapshotRowCeiling });
}

function sameHeader(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
