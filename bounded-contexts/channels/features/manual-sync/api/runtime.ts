import { createHash } from "node:crypto";
import type { PgQueryable, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { MarketplaceChannelInboundClampCapability } from "../../../support/request-support/marketplace-channel-inbound-clamp";
import type { PolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { createId } from "@chase-sets/primitives/typed-ids";
import type { ChannelConnectionServices, PublicChannelConnection } from "../../connections/domain/contracts";
import type { TcgplayerCsvServices } from "../../tcgplayer-csv/api/runtime";
import type { ConnectorFeedServices } from "../../connector-feed/api/runtime";
import { resolveChannelInboundCoverage } from "../domain/inbound-coverage";
import { hasNothingToSend, planStagedImportBatches } from "../../tcgplayer-csv/domain/composition";
import {
  channelSyncRunTerminalStates,
  type ChannelSyncRun,
  type StagedImportBatch,
  type TcgplayerImportSummary,
} from "../../tcgplayer-csv/domain/contracts";
import { isChannelSyncRunTerminalState } from "../../tcgplayer-csv/domain/lifecycle";
import { tcgplayerStagedImportPolicy } from "../../tcgplayer-csv/domain/policy";
import {
  ManualSyncError,
  manualSyncIngestContract,
  resolveManualSyncActions,
  type ManualSyncIngestReceipt,
  type ManualSyncPanel,
  type ManualSyncVerificationCandidate,
} from "../domain/contracts";
import { founderExportIngestProbe, inspectTcgplayerExportBytes } from "../domain/ingest";
import { freezeManualClaimLeasePolicySnapshot, tcgplayerManualClaimLeasePolicy } from "../domain/policy";
import { deriveSellerStagedStatus } from "../domain/staged-status";
import { readSellerHolds } from "../../outbound-sync/api/staged-holds";
import { tcgplayerSellerPortalUrl } from "../../outbound-sync/domain/staged-hold";

export type ManualSyncRuntimeDependencies = Readonly<{
  db: PgTransactionalPool;
  connections: ChannelConnectionServices;
  tcgplayerCsv: TcgplayerCsvServices;
  connectorFeed: Pick<ConnectorFeedServices, "readAuthority">;
  policies: Pick<PolicyRuntime, "resolvePolicy">;
  marketplaceClamp: MarketplaceChannelInboundClampCapability;
  now?: () => string;
}>;

export type ManualSyncIngestInput = Readonly<{
  accountId: string;
  connectionId: string;
  surface: "live" | "staged";
  fileName: string;
  bytes: Uint8Array;
  capturedAt: string;
  capturedAtSource: "operator-declared" | "ingest";
}>;

export interface ManualSyncServices {
  readPanel(input: Readonly<{ accountId: string; connectionId: string }>): Promise<ManualSyncPanel | null>;
  compose(
    input: Readonly<{ accountId: string; connectionId: string }>,
    context: EventStoreContext,
  ): Promise<ManualSyncPanel>;
  claimAndDownload(
    input: Readonly<{ accountId: string; connectionId: string; runId: string; expectedRevision: number }>,
    context: EventStoreContext,
  ): Promise<Readonly<{ run: ChannelSyncRun; batch: StagedImportBatch; fileName: string }>>;
  retryClamp(
    input: Readonly<{ accountId: string; connectionId: string; runId: string; expectedRevision: number }>,
    context: EventStoreContext,
  ): Promise<ManualSyncPanel>;
  release(
    input: Readonly<{ accountId: string; connectionId: string; runId: string; expectedRevision: number }>,
    context: EventStoreContext,
  ): Promise<ChannelSyncRun>;
  recordUploadAttempt(
    input: Readonly<{
      accountId: string;
      connectionId: string;
      runId: string;
      expectedRevision: number;
      uploadAttemptedAt: string;
      fileName: string;
    }>,
    context: EventStoreContext,
  ): Promise<ChannelSyncRun>;
  recordValidationCancellation(
    input: Readonly<{ accountId: string; connectionId: string; runId: string; expectedRevision: number }>,
    context: EventStoreContext,
  ): Promise<ChannelSyncRun>;
  ingest(input: ManualSyncIngestInput): Promise<ManualSyncIngestReceipt>;
  verify(
    input: Readonly<{
      accountId: string;
      connectionId: string;
      runId: string;
      expectedRevision: number;
      verificationSnapshotId: string;
      importSummary: TcgplayerImportSummary;
    }>,
    context: EventStoreContext,
  ): Promise<ChannelSyncRun>;
  /** Puts back on sale what ended runs of this connection still hold paused. */
  resumeListings(
    input: Readonly<{ accountId: string; connectionId: string }>,
    context: EventStoreContext,
  ): Promise<ManualSyncPanel>;
  /** One worker pass over ended runs whose connector is reporting again, so other channels' sales reach Chase Sets. */
  resumeEndedRuns(context: (accountId: string) => EventStoreContext): Promise<number>;
}

export function createManualSyncRuntime(dependencies: ManualSyncRuntimeDependencies): ManualSyncServices {
  const now = dependencies.now ?? (() => new Date().toISOString());

  async function authorize(input: Readonly<{ accountId: string; connectionId: string }>) {
    const connection = await dependencies.connections.getConnection({
      accountId: input.accountId,
      connectionId: input.connectionId,
    });
    if (!connection) throw new ManualSyncError("connection-not-found");
    if (connection.providerKey !== "tcgplayer" || connection.status !== "active") {
      throw new ManualSyncError("manual-sync-unavailable");
    }
    return connection;
  }

  async function authorizeRun(input: Readonly<{ accountId: string; connectionId: string; runId: string }>) {
    const connection = await authorize({ accountId: input.accountId, connectionId: input.connectionId });
    const run = await dependencies.tcgplayerCsv.readRun(input.runId);
    if (!run || run.connectionId !== input.connectionId) throw new ManualSyncError("invalid-action");
    return { connection, run };
  }

  async function readPanel(input: Readonly<{ accountId: string; connectionId: string }>) {
    const connection = await dependencies.connections.getConnection(input);
    if (!connection) return null;
    const run = await readLatestRun(dependencies.db, dependencies.tcgplayerCsv, input.connectionId);
    return buildPanel(dependencies, input.accountId, connection, run, now());
  }

  return {
    readPanel,
    compose: async (input, context) => {
      const connection = await authorize(input);
      const resolvedAt = now();
      const [leaseResolution, batchResolution] = await Promise.all([
        dependencies.policies.resolvePolicy(tcgplayerManualClaimLeasePolicy, { at: resolvedAt }),
        dependencies.policies.resolvePolicy(tcgplayerStagedImportPolicy, { at: resolvedAt }),
      ]);
      const leaseSnapshot = freezeManualClaimLeasePolicySnapshot(leaseResolution);
      const composed = await dependencies.tcgplayerCsv.composeTcgplayerSyncRun(
        {
          runId: createId("csr"),
          connectionId: input.connectionId,
          claimant: { claimantKind: "manual", claimantId: context.audit.performedByUserId },
          leaseMs: leaseSnapshot.value.leaseMs,
          manualClaimLeasePolicySnapshot: leaseSnapshot,
          resolvedPolicy: batchResolution.value,
          composedAt: resolvedAt,
        },
        context,
      );
      if (!composed) throw new ManualSyncError("invalid-action", "No claimed publication work is available.");
      const run = hasNothingToSend(composed.run)
        ? await endRunWithNothingToSend(dependencies, input, composed.run, context)
        : composed.run;
      return buildPanel(dependencies, input.accountId, connection, run, now());
    },
    claimAndDownload: async (input, context) => {
      const { run } = await authorizeRun(input);
      assertManualRunAction(run, input.expectedRevision, "composed");
      // A run that an earlier release made, or that could not be ended when it was made.
      if (hasNothingToSend(run)) {
        await endRunWithNothingToSend(dependencies, input, run, context);
        throw new ManualSyncError("nothing-to-send");
      }
      const header = await readRunHeader(dependencies.db, run.runId);
      const batch = planStagedImportBatches({
        runId: run.runId,
        reservationId: run.reservationId,
        header,
        members: run.members,
      })[0];
      if (!batch) throw new ManualSyncError("invalid-action", "The run has no composed Staged rows.");
      // Only now, so that no listing is paused for a file that cannot be made.
      await pauseRunListings(dependencies, input, run, context);
      const claimed = await dependencies.tcgplayerCsv
        .claimRun({ runId: run.runId, expectedRevision: input.expectedRevision }, context)
        .catch(async (error: unknown) => {
          // The run may have ended while its listings were being paused.
          await offerListingsBack(dependencies, input, context);
          throw error;
        });
      return { run: claimed, batch, fileName: `tcgplayer-staged-${run.runId}.csv` };
    },
    retryClamp: async (input, context) => {
      const { connection, run } = await authorizeRun(input);
      assertManualRunAction(run, input.expectedRevision, "composed");
      if (hasNothingToSend(run)) {
        const ended = await endRunWithNothingToSend(dependencies, input, run, context);
        return buildPanel(dependencies, input.accountId, connection, ended, now());
      }
      await pauseRunListings(dependencies, input, run, context);
      return buildPanel(dependencies, input.accountId, connection, run, now());
    },
    release: async (input, context) => {
      const { run } = await authorizeRun(input);
      assertManualRunAction(run, input.expectedRevision, "claimed");
      if (run.uploadAttemptedAt !== null) throw new ManualSyncError("invalid-action");
      const released = await dependencies.tcgplayerCsv.releaseRun(
        { runId: input.runId, expectedRevision: input.expectedRevision },
        context,
      );
      await offerListingsBack(dependencies, input, context);
      return released;
    },
    recordUploadAttempt: async (input, context) => {
      const { run } = await authorizeRun(input);
      assertManualRunAction(run, input.expectedRevision, "claimed");
      return dependencies.tcgplayerCsv.recordUploadAttempt(
        {
          runId: input.runId,
          expectedRevision: input.expectedRevision,
          uploadAttemptedAt: input.uploadAttemptedAt,
          fileName: input.fileName,
        },
        context,
      );
    },
    recordValidationCancellation: async (input, context) => {
      const { run } = await authorizeRun(input);
      assertManualRunAction(run, input.expectedRevision, "claimed");
      if (run.uploadAttemptedAt !== null) throw new ManualSyncError("invalid-action");
      const cancelled = await dependencies.tcgplayerCsv.recordValidationCancellation(
        { runId: input.runId, expectedRevision: input.expectedRevision },
        context,
      );
      await offerListingsBack(dependencies, input, context);
      return cancelled;
    },
    ingest: async (input) => {
      await authorize(input);
      const inspected = inspectTcgplayerExportBytes(input.bytes);
      const observedAt = now();
      const probe =
        input.surface === "live"
          ? founderExportIngestProbe(inspected, { fileName: input.fileName, observedAt })
          : {
              fileName: input.fileName,
              byteSize: inspected.byteSize,
              logicalRows: inspected.logicalRows,
              headerSha256: createHash("sha256").update(inspected.headerText, "utf8").digest("hex"),
              observedAt,
            };
      const ingested = await dependencies.tcgplayerCsv.ingestTcgplayerExportSnapshot({
        snapshotId: createId("cis"),
        connectionId: input.connectionId,
        surface: input.surface,
        csv: inspected.csv,
        limits: { maxRecords: manualSyncIngestContract.maxRecords },
        ingestedAt: observedAt,
        capturedAt: input.capturedAt,
        capturedAtSource: input.capturedAtSource,
      });
      if (ingested.kind === "refused") {
        return { surface: input.surface, probe, outcome: { kind: "refused", reason: ingested.reason } };
      }
      if (!ingested.snapshot) throw new Error("Ingested Channel Inventory Snapshot is unavailable.");
      return {
        surface: input.surface,
        probe,
        outcome: {
          kind: "ingested",
          snapshotId: ingested.snapshot.snapshotId,
          snapshotGeneration: ingested.snapshot.snapshotGeneration,
          parsedRowCount: ingested.snapshot.parsedRowCount,
        },
      };
    },
    verify: async (input, context) => {
      const { run } = await authorizeRun(input);
      assertManualRunAction(run, input.expectedRevision, "awaiting-verification");
      return dependencies.tcgplayerCsv.verifyRun(
        {
          runId: input.runId,
          expectedRevision: input.expectedRevision,
          verificationSnapshotId: input.verificationSnapshotId,
          importSummary: input.importSummary,
        },
        context,
      );
    },
    resumeListings: async (input, context) => {
      const connection = await dependencies.connections.getConnection({
        accountId: input.accountId,
        connectionId: input.connectionId,
      });
      if (!connection) throw new ManualSyncError("connection-not-found");
      const ended = await dependencies.db.query<{ run_id: string }>(
        `SELECT held.run_id ${endedRunsHoldingListingsSql} ORDER BY held.run_id`,
        [input.accountId, input.connectionId, channelSyncRunTerminalStates],
      );
      for (const row of ended.rows) await offerListingsBack(dependencies, { ...input, runId: row.run_id }, context);
      const run = await readLatestRun(dependencies.db, dependencies.tcgplayerCsv, input.connectionId);
      return buildPanel(dependencies, input.accountId, connection, run, now());
    },
    resumeEndedRuns: async (context) => {
      // The worker holds no seller grant, so an extension that checked in on time is its proof of inbound coverage.
      const due = await dependencies.db.query<{ run_id: string; connection_id: string; account_id: string }>(
        `SELECT held.run_id,held.connection_id,held.account_id
           FROM channels_manual_sync_clamp_status AS held
           JOIN channel_sync_runs AS run ON run.run_id=held.run_id
           JOIN channel_connections AS connection ON connection.connection_id=held.connection_id
            AND connection.status IN ('active','paused')
           JOIN channel_connector_pairings AS pairing ON pairing.connection_id=held.connection_id
            AND pairing.state='paired'
           JOIN channel_connector_liveness_authority AS seen ON seen.connection_id=held.connection_id
            AND seen.live_pairing_id=pairing.pairing_id AND seen.heartbeat_due_at > $2::timestamptz
          WHERE held.state<>'released' AND run.state = ANY($1::text[])
          ORDER BY held.updated_at,held.run_id LIMIT 20`,
        [channelSyncRunTerminalStates, now()],
      );
      const failures: unknown[] = [];
      let resumed = 0;
      for (const row of due.rows)
        try {
          const input = { accountId: row.account_id, connectionId: row.connection_id, runId: row.run_id };
          if (await putListingsBack(dependencies, input, context(row.account_id))) resumed += 1;
        } catch (error) {
          // It goes to the back of the line, so it never keeps the others waiting.
          await dependencies.db.query("UPDATE channels_manual_sync_clamp_status SET updated_at=now() WHERE run_id=$1", [
            row.run_id,
          ]);
          failures.push(error);
        }
      if (failures.length) throw failures[0];
      return resumed;
    },
  };
}

/** $1 account, $2 connection, $3 the states in which a run has ended. */
const endedRunsHoldingListingsSql = `FROM channels_manual_sync_clamp_status AS held
           JOIN channel_sync_runs AS run ON run.run_id=held.run_id
          WHERE held.account_id=$1 AND held.connection_id=$2 AND held.state<>'released'
            AND run.state = ANY($3::text[])`;

/** Nothing is paused for such a run. What an earlier release paused for it is offered back; the panel shows what stays. */
async function endRunWithNothingToSend(
  dependencies: ManualSyncRuntimeDependencies,
  input: Readonly<{ accountId: string; connectionId: string }>,
  run: ChannelSyncRun,
  context: EventStoreContext,
): Promise<ChannelSyncRun> {
  const ended = await dependencies.tcgplayerCsv.endRunWithNothingToSend(
    { runId: run.runId, expectedRevision: run.revision },
    context,
  );
  const { accountId, connectionId } = input;
  await offerListingsBack(dependencies, { accountId, connectionId, runId: run.runId }, context);
  return ended;
}

function requireClamp(capability: MarketplaceChannelInboundClampCapability) {
  if (capability.kind !== "available") throw new ManualSyncError("inbound-clamp-recovery");
  return capability.port;
}

/**
 * Puts an ended run's listings back on sale and reports whether none are left. A run that never paused anything, or
 * has not ended, is left alone: another tab may have just claimed it.
 */
async function putListingsBack(
  dependencies: ManualSyncRuntimeDependencies,
  input: Readonly<{ accountId: string; connectionId: string; runId: string }>,
  context: EventStoreContext,
): Promise<boolean> {
  const run = await dependencies.tcgplayerCsv.readRun(input.runId);
  if (!run || !isChannelSyncRunTerminalState(run.state)) return false;
  const paused = await dependencies.db.query(
    "SELECT 1 FROM channels_manual_sync_clamp_status WHERE run_id=$1 AND connection_id=$2 AND account_id=$3",
    [input.runId, input.connectionId, input.accountId],
  );
  if (paused.rows.length === 0) return false;
  const recovery = await requireClamp(dependencies.marketplaceClamp).recover(
    {
      accountId: input.accountId,
      connectionId: input.connectionId,
      runId: input.runId,
      listingIds: run.members.map((member) => member.listingId),
    },
    context,
  );
  await dependencies.db.query(
    `UPDATE channels_manual_sync_clamp_status
        SET state=$4,run_revision=$5,requested_listing_count=$6,affected_listing_count=$7,updated_at=now()
      WHERE run_id=$1 AND connection_id=$2 AND account_id=$3 AND run_revision <= $5`,
    [
      input.runId,
      input.connectionId,
      input.accountId,
      recovery.heldListingCount === 0 ? "released" : "engaged",
      run.revision,
      run.members.length,
      recovery.examinedListingCount,
    ],
  );
  return recovery.heldListingCount === 0;
}

/** The run has already ended, so a failure here is not the action's. What is still paused stays on record to retry. */
async function offerListingsBack(...args: Parameters<typeof putListingsBack>): Promise<void> {
  await putListingsBack(...args).catch(() => false);
}

async function readLatestRun(
  db: PgQueryable,
  tcgplayerCsv: TcgplayerCsvServices,
  connectionId: string,
): Promise<ChannelSyncRun | null> {
  const result = await db.query<{ run_id: string }>(
    "SELECT run_id FROM channel_sync_runs WHERE connection_id=$1 ORDER BY sequence DESC LIMIT 1",
    [connectionId],
  );
  return result.rows[0] ? tcgplayerCsv.readRun(result.rows[0].run_id) : null;
}

async function buildPanel(
  dependencies: ManualSyncRuntimeDependencies,
  accountId: string,
  connection: PublicChannelConnection,
  run: ChannelSyncRun | null,
  currentAt: string,
): Promise<ManualSyncPanel> {
  const input = { accountId, connectionId: connection.connectionId };
  const inboundCoverage = await readInboundCoverage(dependencies, input);
  const [attentionReason, verificationCandidate, holds, held] = await Promise.all([
    run ? readAttentionReason(dependencies.db, run) : null,
    run ? readVerificationCandidate(dependencies.db, run) : null,
    readSellerHolds(dependencies.db, input),
    dependencies.db.query(`SELECT 1 ${endedRunsHoldingListingsSql} LIMIT 1`, [
      accountId,
      connection.connectionId,
      channelSyncRunTerminalStates,
    ]),
  ]);
  const available = connection.providerKey === "tcgplayer" && connection.status === "active";
  const listingsPaused = held.rows.length > 0;
  return {
    connection,
    inboundCoverage,
    run,
    actions: [
      ...(available ? resolveManualSyncActions(run, attentionReason) : []),
      ...(listingsPaused ? (["resume-listings"] as const) : []),
    ],
    listingsPaused,
    leaseCountdownMs: run ? Math.max(0, Date.parse(run.leaseExpiresAt) - Date.parse(currentAt)) : null,
    requestedListingCount: run?.members.length ?? 0,
    composedListingCount: run?.members.filter((member) => member.memberKind === "composed").length ?? 0,
    attentionReason,
    verificationCandidate,
    stagedStatus: deriveSellerStagedStatus(run, holds, tcgplayerSellerPortalUrl),
  };
}

async function readInboundCoverage(
  dependencies: ManualSyncRuntimeDependencies,
  input: Readonly<{ accountId: string; connectionId: string }>,
) {
  const authority = await dependencies.connectorFeed.readAuthority(input).catch(() => {
    throw new ManualSyncError("manual-sync-unavailable");
  });
  return resolveChannelInboundCoverage(authority, input);
}

async function readVerificationCandidate(
  db: PgQueryable,
  run: ChannelSyncRun,
): Promise<ManualSyncVerificationCandidate | null> {
  if (run.state !== "awaiting-verification" || run.uploadAttemptedAt === null) return null;
  const result = await db.query<{
    snapshot_id: string;
    snapshot_generation: string | number;
    parsed_row_count: number;
    captured_at: string | Date;
    ingested_at: string | Date;
  }>(
    `SELECT snapshot_id,snapshot_generation,parsed_row_count,captured_at,ingested_at
       FROM channel_inventory_snapshots
      WHERE connection_id=$1 AND surface='staged' AND snapshot_generation > $2 AND ingested_at >= $3::timestamptz
      ORDER BY snapshot_generation DESC LIMIT 1`,
    [run.connectionId, run.basisSnapshotGeneration, run.uploadAttemptedAt],
  );
  const row = result.rows[0];
  return row
    ? {
        snapshotId: row.snapshot_id,
        snapshotGeneration: Number(row.snapshot_generation),
        parsedRowCount: row.parsed_row_count,
        capturedAt: instant(row.captured_at),
        ingestedAt: instant(row.ingested_at),
      }
    : null;
}

function instant(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

/**
 * While TCGplayer's sales cannot reach Chase Sets, the file's listings are paused here so the same card cannot sell
 * twice. With a working extension the sales arrive on their own and nothing is paused.
 */
async function pauseRunListings(
  dependencies: ManualSyncRuntimeDependencies,
  input: Readonly<{ accountId: string; connectionId: string; runId: string }>,
  run: ChannelSyncRun,
  context: EventStoreContext,
) {
  if (run.membershipCompleteness.kind !== "complete") throw new ManualSyncError("invalid-action");
  const listingIds = run.members.map((member) => member.listingId);
  if (listingIds.length < 1 || new Set(listingIds).size !== listingIds.length) {
    throw new ManualSyncError("invalid-action", "Channel Sync Run listing membership is not exact and unique.");
  }
  const { accountId, connectionId } = input;
  if ((await readInboundCoverage(dependencies, { accountId, connectionId })).state === "live") {
    // An earlier attempt that paused only some listings needs no retry. They go back on sale when the run ends.
    await dependencies.db.query(
      "UPDATE channels_manual_sync_clamp_status SET state='engaged',updated_at=now() WHERE run_id=$1 AND state='recovery'",
      [input.runId],
    );
    return;
  }
  const clamp = requireClamp(dependencies.marketplaceClamp);
  // On record first, so a pause that outlives this request can still be found and undone. A record at a later
  // revision means that this run has moved on, also while its own row is being rebuilt and shows an older state.
  const recorded = await recordClampStatus(dependencies.db, input, run.revision, {
    kind: "engaged",
    requestedListingCount: listingIds.length,
    affectedListingCount: 0,
  });
  if (!recorded) throw new ManualSyncError("invalid-action");
  let result: Awaited<ReturnType<typeof clamp.engage>>;
  try {
    result = await clamp.engage({ accountId, connectionId, runId: input.runId, listingIds }, context);
  } finally {
    await reopenEndedRun(dependencies, input, context);
  }
  if (!(await recordClampStatus(dependencies.db, input, run.revision, result)))
    throw new ManualSyncError("invalid-action");
  if (result.kind !== "engaged") throw new ManualSyncError("inbound-clamp-recovery");
}

/** The run may have ended and put its listings back while some were still being paused. Those go back on sale too. */
async function reopenEndedRun(
  dependencies: ManualSyncRuntimeDependencies,
  input: Readonly<{ accountId: string; connectionId: string; runId: string }>,
  context: EventStoreContext,
) {
  const reopened = await dependencies.db.query(
    `UPDATE channels_manual_sync_clamp_status SET state='engaged',updated_at=now()
      WHERE run_id=$1 AND connection_id=$2 AND account_id=$3 AND state='released' RETURNING run_id`,
    [input.runId, input.connectionId, input.accountId],
  );
  if (reopened.rows.length > 0) await offerListingsBack(dependencies, input, context);
}

async function readAttentionReason(db: PgQueryable, run: ChannelSyncRun) {
  if (run.state === "application-unknown") return "unknown" as const;
  if (run.state !== "composed") return null;
  const result = await db.query<{ state: string }>(
    "SELECT state FROM channels_manual_sync_clamp_status WHERE run_id=$1",
    [run.runId],
  );
  return result.rows[0]?.state === "recovery" ? ("recovery" as const) : ("ready" as const);
}

async function readRunHeader(db: PgQueryable, runId: string): Promise<readonly string[]> {
  const result = await db.query<{ csv_header: unknown }>("SELECT csv_header FROM channel_sync_runs WHERE run_id=$1", [
    runId,
  ]);
  const header = result.rows[0]?.csv_header;
  if (!Array.isArray(header) || header.length === 0 || !header.every((column) => typeof column === "string")) {
    throw new ManualSyncError("invalid-action", "Channel Sync Run CSV header is unavailable.");
  }
  return header;
}

/** False when nothing was recorded because the record belongs to a later revision of the run. */
async function recordClampStatus(
  db: PgQueryable,
  input: Readonly<{ accountId: string; connectionId: string; runId: string }>,
  runRevision: number,
  clamp: Readonly<{ kind: "engaged" | "recovery"; requestedListingCount: number; affectedListingCount: number }>,
): Promise<boolean> {
  const written = await db.query(
    `INSERT INTO channels_manual_sync_clamp_status
     (run_id,connection_id,account_id,run_revision,state,requested_listing_count,affected_listing_count,updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,now())
     ON CONFLICT (run_id) DO UPDATE SET
       state=EXCLUDED.state,
       requested_listing_count=EXCLUDED.requested_listing_count,
       affected_listing_count=EXCLUDED.affected_listing_count,
       updated_at=EXCLUDED.updated_at,
       run_revision=EXCLUDED.run_revision
     WHERE channels_manual_sync_clamp_status.connection_id=EXCLUDED.connection_id
       AND channels_manual_sync_clamp_status.account_id=EXCLUDED.account_id
       AND channels_manual_sync_clamp_status.run_revision <= EXCLUDED.run_revision`,
    [
      input.runId,
      input.connectionId,
      input.accountId,
      runRevision,
      clamp.kind,
      clamp.requestedListingCount,
      clamp.affectedListingCount,
    ],
  );
  return (written.rowCount ?? 0) === 1;
}

function assertManualRunAction(run: ChannelSyncRun, expectedRevision: number, state: ChannelSyncRun["state"]) {
  if (
    run.claimant.claimantKind !== "manual" ||
    run.revision !== expectedRevision ||
    run.state !== state ||
    run.membershipCompleteness.kind !== "complete"
  ) {
    throw new ManualSyncError("invalid-action");
  }
}
