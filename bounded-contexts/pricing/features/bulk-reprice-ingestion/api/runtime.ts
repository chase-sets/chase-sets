import type { MarketplaceBulkListingPriceUpdateInput } from "../../../support/request-support/marketplace-listings";
import { createHash } from "node:crypto";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import {
  createDurableJobExecutionContext,
  createDurableJobProgressCheckpoint,
  createPostgresDurableJobStore,
  isDurableJobHandoffError,
  runDurableJobSideEffect,
  type DurableJobEvent,
  type DurableJobExecutionContext,
  type DurableJobPublicSnapshot,
  type DurableJobRecord,
  toDurableJobPublicSnapshot,
} from "@chase-sets/platform-runtime/durable-job-store";
import { chunkItems, defaultLaneYield } from "@chase-sets/platform-runtime/bulk-append-lane";
import { createPolicyResolver } from "@chase-sets/platform-policy/resolver";
import { createInternalId } from "@chase-sets/primitives/typed-ids";
import { normalizeMoneyAmount, tryMoneyToCents } from "@chase-sets/primitives/money";
import { applyBulkRepriceWaveUpdates, bulkRepriceRowDecision } from "./wave-outcomes";
import {
  parseBulkRepriceCsv,
  parseBulkRepriceJsonRows,
  buildBulkRepriceResultsCsv,
  type BulkRepriceInputRow,
} from "../domain/csv";
import { bulkRepriceIngestionPolicy, type BulkRepriceIngestionPolicyValue } from "../domain/policy";
import {
  checkBulkRepriceCreateRateLimit,
  listBulkRepriceRows,
  summarizeBulkRepriceRowOutcomes,
  upsertBulkRepriceRows,
  type BulkRepriceRowUpsert,
} from "../read-model/queries";

export class BulkRepriceIngestionDomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BulkRepriceIngestionDomainError";
  }
}

/** The attempt identity already names a job for different parsed rows. */
export class BulkRepriceAttemptConflictError extends BulkRepriceIngestionDomainError {
  constructor() {
    super("This upload attempt was already used for different rows. Start a new upload attempt.");
    this.name = "BulkRepriceAttemptConflictError";
  }
}

const BULK_REPRICE_ATTEMPT_KEY = /^[A-Za-z0-9_-]{22,128}$/;

function bulkRepriceDigest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/**
 * One job per account and upload attempt. The job id binds the attempt; the input id also binds the canonical
 * parsed rows, so an identical retry shares its input and a changed retry can never overwrite the first one.
 */
function bulkRepriceAttempt(accountId: string, idempotencyKey: string, rows: readonly BulkRepriceInputRow[]) {
  if (!BULK_REPRICE_ATTEMPT_KEY.test(idempotencyKey)) {
    throw new BulkRepriceIngestionDomainError("The upload attempt identity is invalid.");
  }
  const attempt = bulkRepriceDigest(["bulk-reprice-attempt", accountId, idempotencyKey]).slice(0, 40);
  const rowsHash = bulkRepriceDigest(["bulk-reprice-rows", rows]);
  return {
    jobId: `job_bri_${attempt}`,
    inputId: `bri_${attempt}_${rowsHash.slice(0, 24)}`,
    rowsHash,
  };
}

/** One target attempt per job row: a re-claimed wave replays each row's first Listing receipt. */
function bulkRepriceTargetKey(jobId: string, listingId: string, rowNumber: number): string {
  return `bri_row_${bulkRepriceDigest(["bulk-reprice-row", jobId, listingId, rowNumber]).slice(0, 48)}`;
}

function bulkRepriceWaveBatchId(jobId: string, waveIndex: number): string {
  return `bri_wave_${bulkRepriceDigest(["bulk-reprice-wave", jobId, waveIndex]).slice(0, 48)}`;
}

/**
 * The Marketplace port this feature drives to apply the diffed deltas --
 * the SAME chunked-append + per-account-terms-session path (the m113 throughput lane)
 * the recommendations feature already uses for its own bulk price updates.
 * Bulk reprice ingestion never creates listings and never mutates
 * Marketplace state any other way.
 */
export type BulkRepriceListingOutcome = Readonly<{
  listingId: string;
  outcome: "applied" | "no_op" | "conflict" | "error" | "unknown";
  message?: string;
}>;

export type BulkRepriceMarketplaceListingGateway = Readonly<{
  applyBulkListingPriceUpdates: (
    body: Readonly<{ batchId: string; updates: readonly MarketplaceBulkListingPriceUpdateInput[] }>,
  ) => Promise<Readonly<{ items: readonly BulkRepriceListingOutcome[] }>>;
}>;

/**
 * The Inventory port this feature drives for native-SKU resolution (m71
 * account_sku_mappings machinery reused via a dedicated batch endpoint --
 * see `bounded-contexts/inventory/features/import-batches/read-model/account-sku-mappings.ts`).
 * Rows that supply a `listingId` directly never call this gateway.
 */
export type BulkRepriceInventorySkuResolution =
  | Readonly<{ sellerSku: string; status: "missing" | "ambiguous" | "unmapped-item" }>
  | Readonly<{ sellerSku: string; status: "mapped"; inventoryItemId: string }>;

export type BulkRepriceInventorySkuGateway = Readonly<{
  resolveSellerSkusToInventoryItems: (
    sellerSkus: readonly string[],
  ) => Promise<readonly BulkRepriceInventorySkuResolution[]>;
}>;

export type BulkRepriceJobPayload = Readonly<{
  accountId: string;
  inputId: string;
  rowCount: number;
  /** Present on attempt-keyed jobs: the canonical parsed-row hash an identical retry must match. */
  rowsHash?: string;
}>;

export type BulkRepriceJobProgress = Readonly<{
  phase: "queued" | "processing" | "completed" | "failed";
  completed: number;
  total: number;
  message: string | null;
}>;

export type BulkRepriceJobResult = Readonly<{
  applied: number;
  unchanged: number;
  failed: number;
  total: number;
}>;

export type BulkRepriceJob = DurableJobRecord<BulkRepriceJobPayload, BulkRepriceJobProgress, BulkRepriceJobResult>;
export type BulkRepriceJobStatus = DurableJobPublicSnapshot<BulkRepriceJobProgress, BulkRepriceJobResult>;

export function toBulkRepriceJobStatus(job: BulkRepriceJob): BulkRepriceJobStatus {
  return toDurableJobPublicSnapshot(job);
}

const BULK_REPRICE_JOB_KIND = "bulk-reprice";

type BulkRepriceRuntimeDeps = Readonly<{ db: PgQueryable }>;

function jobProgress(
  phase: BulkRepriceJobProgress["phase"],
  completed: number,
  total: number,
  message: string | null,
): BulkRepriceJobProgress {
  return { phase, completed, total, message };
}

function normalizeMoney(value: string): string {
  return normalizeMoneyAmount(value);
}

function storableMoneyOrNull(value: string | null): string | null {
  return value !== null && tryMoneyToCents(value) !== null ? normalizeMoney(value) : null;
}

const BULK_REPRICE_CANCELLED_ERROR = "Bulk reprice job was cancelled by the seller.";
/** What the seller reads when a job stops. The error behind it is only logged. */
const BULK_REPRICE_STOPPED_ERROR =
  "We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again.";
const ACTIVE_JOB_INDEX_NAME = "pricing_bulk_reprice_jobs_one_active_per_account_idx";

function isActiveJobUniqueConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const candidate = error as Readonly<{ code?: unknown; constraint?: unknown }>;
  return candidate.code === "23505" && candidate.constraint === ACTIVE_JOB_INDEX_NAME;
}

function isEligibleListingStatus(status: string): boolean {
  return status === "active" || status === "draft";
}

export type BulkRepriceIngestionServices = Readonly<{
  resolvePolicy: () => Promise<BulkRepriceIngestionPolicyValue>;
  checkCreateJobRateLimit: (accountId: string) => ReturnType<typeof checkBulkRepriceCreateRateLimit>;
  enqueueJob: (
    params: Readonly<{
      accountId: string;
      csvText?: string;
      rows?: readonly Readonly<{ sellerSku?: unknown; listingId?: unknown; newPriceAmount?: unknown }>[];
      sourceFilename?: string | null;
      /** Upload attempt identity: an identical retry returns the first job, changed rows conflict. */
      idempotencyKey?: string;
    }>,
    context: EventStoreContext,
  ) => Promise<BulkRepriceJob>;
  getJob: (jobId: string) => Promise<BulkRepriceJob | null>;
  listJobEvents: (
    jobId: string,
    afterSequence?: number,
  ) => Promise<readonly DurableJobEvent<BulkRepriceJobPayload, BulkRepriceJobProgress, BulkRepriceJobResult>[]>;
  waitForJobEvents: (jobId: string, signal?: AbortSignal) => Promise<void>;
  cancelJob: (jobId: string, accountId: string) => Promise<BulkRepriceJob>;
  listJobRows: (
    jobId: string,
    params?: Readonly<{ limit?: number; offset?: number }>,
  ) => ReturnType<typeof listBulkRepriceRows>;
  getResultsCsv: (jobId: string) => Promise<string>;
  pruneJobRetention: (input?: { completedBefore?: string | Date; limit?: number }) => Promise<number>;
  processNextBulkRepriceJob: (input: {
    claimOwnerId: string;
    claimTtlMs: number;
    workflowMaxActiveClaims?: number;
    jobMaxActiveClaims?: number;
    laneName?: string | null;
    marketplaceListingGatewayForAccount: (accountId: string) => BulkRepriceMarketplaceListingGateway;
    inventorySkuGatewayForAccount: (accountId: string) => BulkRepriceInventorySkuGateway;
    /** Told the error that stopped a job, which the seller does not see. */
    onJobFailed?: (error: unknown, job: Readonly<{ jobId: string }>) => void;
    signal?: AbortSignal;
    throwIfLeaseLost?: () => void;
  }) => Promise<number>;
}>;

export function createBulkRepriceIngestionRuntime(deps: BulkRepriceRuntimeDeps): BulkRepriceIngestionServices {
  const jobStore = createPostgresDurableJobStore<BulkRepriceJobPayload, BulkRepriceJobProgress, BulkRepriceJobResult>(
    deps.db,
    { jobsTable: "pricing_bulk_reprice_jobs", eventsTable: "pricing_bulk_reprice_job_events" },
  );
  const policyResolver = createPolicyResolver({ db: deps.db });

  async function resolvePolicy() {
    return (await policyResolver.resolvePolicy(bulkRepriceIngestionPolicy)).value;
  }

  async function checkCreateJobRateLimit(accountId: string) {
    const policy = await resolvePolicy();
    return checkBulkRepriceCreateRateLimit(deps.db, {
      accountId,
      max: policy.createJobRateLimitMax,
      windowMs: policy.createJobRateLimitWindowMs,
    });
  }

  async function loadInputRows(inputId: string): Promise<readonly BulkRepriceInputRow[]> {
    const inputResult = await deps.db.query<{ rows: unknown }>(
      `SELECT rows FROM pricing_bulk_reprice_job_inputs WHERE input_id = $1`,
      [inputId],
    );
    return (
      typeof inputResult.rows[0]?.rows === "string"
        ? JSON.parse(inputResult.rows[0].rows as string)
        : (inputResult.rows[0]?.rows ?? [])
    ) as BulkRepriceInputRow[];
  }

  async function finalizeCancelledJob(job: BulkRepriceJob, inputRows: readonly BulkRepriceInputRow[]) {
    // The cancelled record, not the pre-cancel read, proves whether a worker could have sent updates.
    if (job.startedAt === null && job.attemptCount === 0) {
      await upsertBulkRepriceRows(deps.db, {
        jobId: job.jobId,
        rows: inputRows.map((row) => ({
          rowNumber: row.rowNumber,
          sellerSku: row.sellerSku,
          listingId: row.listingId,
          requestedPriceAmount: storableMoneyOrNull(row.newPriceAmount),
          resolvedListingId: null,
          previousPriceAmount: null,
          outcome: "failed" as const,
          errorMessage:
            row.validationErrors.length > 0
              ? row.validationErrors.join(" ")
              : "Row was not processed because the bulk reprice job was cancelled.",
        })),
      });
    }
    const summary = await summarizeBulkRepriceRowOutcomes(deps.db, { jobId: job.jobId });
    const unresolved = inputRows.length - summary.total;
    const message =
      unresolved > 0
        ? `Cancelled by account. ${unresolved} price update outcome(s) remain unknown; these updates may already have applied.`
        : "Cancelled by account.";
    const progress = jobProgress("failed", summary.total, inputRows.length, message);
    const result = { ...summary, total: inputRows.length };
    await deps.db.query(
      `UPDATE pricing_bulk_reprice_jobs
       SET progress = $2::jsonb,
           result = $3::jsonb,
           updated_at = now()
       WHERE job_id = $1
         AND status = 'failed'
         AND error_message = $4`,
      [job.jobId, JSON.stringify(progress), JSON.stringify(result), BULK_REPRICE_CANCELLED_ERROR],
    );
    return (await jobStore.get(job.jobId)) ?? job;
  }

  const enqueueJob: BulkRepriceIngestionServices["enqueueJob"] = async (params, context) => {
    const policy = await resolvePolicy();
    if (!policy.enabled) {
      throw new BulkRepriceIngestionDomainError("Bulk reprice ingestion is not enabled for this account.");
    }

    const rows = params.csvText ? parseBulkRepriceCsv(params.csvText) : parseBulkRepriceJsonRows(params.rows ?? []);
    if (rows.length === 0) {
      throw new BulkRepriceIngestionDomainError("Upload contains no rows.");
    }
    if (rows.length > policy.maxRowsPerUpload) {
      throw new BulkRepriceIngestionDomainError(
        `Upload has ${rows.length} rows, which exceeds the ${policy.maxRowsPerUpload}-row limit per upload.`,
      );
    }

    const attempt =
      params.idempotencyKey === undefined ? null : bulkRepriceAttempt(params.accountId, params.idempotencyKey, rows);
    const adopt = (job: BulkRepriceJob) => {
      if (job.payload.accountId !== params.accountId || job.payload.rowsHash !== attempt?.rowsHash) {
        throw new BulkRepriceAttemptConflictError();
      }
      return job;
    };
    if (attempt) {
      const existing = await jobStore.get(attempt.jobId);
      if (existing) return adopt(existing);
    }
    const inputId = attempt?.inputId ?? createInternalId("bri");
    await deps.db.query(
      `INSERT INTO pricing_bulk_reprice_job_inputs (input_id, account_id, rows, row_count, source_filename, created_at)
       VALUES ($1, $2, $3::jsonb, $4, $5, now())
       ON CONFLICT (input_id) DO NOTHING`,
      [inputId, params.accountId, JSON.stringify(rows), rows.length, params.sourceFilename ?? null],
    );

    try {
      return await jobStore.enqueue({
        jobId: attempt?.jobId ?? createInternalId("job"),
        jobKind: BULK_REPRICE_JOB_KIND,
        payload: {
          accountId: params.accountId,
          inputId,
          rowCount: rows.length,
          ...(attempt ? { rowsHash: attempt.rowsHash } : {}),
        },
        progress: jobProgress("queued", 0, rows.length, "Bulk reprice job queued."),
        eventContext: context,
      });
    } catch (error) {
      // An identical attempt that won the race owns this input; only an unreferenced input is removed.
      const raced = attempt ? await jobStore.get(attempt.jobId) : null;
      if (raced) return adopt(raced);
      await deps.db
        .query(
          `DELETE FROM pricing_bulk_reprice_job_inputs AS input
            WHERE input.input_id = $1
              AND NOT EXISTS (
                SELECT 1 FROM pricing_bulk_reprice_jobs AS job WHERE job.payload->>'inputId' = input.input_id
              )`,
          [inputId],
        )
        .catch(() => undefined);
      if (isActiveJobUniqueConflict(error)) {
        throw new BulkRepriceIngestionDomainError(
          "This account already has an active bulk reprice job. Wait for it to finish, or cancel it, before starting another.",
        );
      }
      throw error;
    }
  };

  const cancelJob: BulkRepriceIngestionServices["cancelJob"] = async (jobId, accountId) => {
    const job = await jobStore.get(jobId);
    if (!job || job.payload.accountId !== accountId) {
      throw new BulkRepriceIngestionDomainError("Bulk reprice job not found.");
    }
    const cancelled = await jobStore.cancel({
      jobId,
      progress: { ...job.progress, phase: "failed", message: "Cancelled by seller." },
      errorMessage: BULK_REPRICE_CANCELLED_ERROR,
      allowedStatuses: ["queued", "running"],
    });
    if (!cancelled) {
      // A cancel whose response was lost converges on the recorded cancellation instead of failing.
      const current = await jobStore.get(jobId);
      if (current?.status === "failed" && current.errorMessage === BULK_REPRICE_CANCELLED_ERROR) {
        return finalizeCancelledJob(current, await loadInputRows(current.payload.inputId));
      }
      throw new BulkRepriceIngestionDomainError("Bulk reprice job could not be cancelled.");
    }
    return finalizeCancelledJob(cancelled, await loadInputRows(cancelled.payload.inputId));
  };

  const getResultsCsv: BulkRepriceIngestionServices["getResultsCsv"] = async (jobId) => {
    const rows = await listBulkRepriceRows(deps.db, { jobId });
    return buildBulkRepriceResultsCsv(rows);
  };

  const processNextBulkRepriceJob: BulkRepriceIngestionServices["processNextBulkRepriceJob"] = async (input) => {
    const claimed = await jobStore.claimNext({
      claimOwnerId: input.claimOwnerId,
      claimTtlMs: input.claimTtlMs,
      jobKinds: [BULK_REPRICE_JOB_KIND],
    });
    if (!claimed) {
      return 0;
    }

    let inputRows: readonly BulkRepriceInputRow[] = [];
    let unknown = 0;
    let latestProgress = claimed.progress;
    let latestResult = claimed.result;
    const unknownWarning = () =>
      `${unknown} Marketplace price update outcome(s) remain unknown after retry; these updates may already have applied.`;
    const finishHandoff = async () => {
      const current = await jobStore.get(claimed.jobId);
      if (current?.status === "failed" && current.errorMessage === BULK_REPRICE_CANCELLED_ERROR) {
        await finalizeCancelledJob(
          current,
          inputRows.length > 0 ? inputRows : await loadInputRows(current.payload.inputId),
        );
      }
      return 0;
    };
    try {
      input.throwIfLeaseLost?.();
      if (input.signal?.aborted) {
        throw new Error("Bulk reprice job was cancelled.");
      }
      if (!claimed.eventContext) {
        throw new Error("Bulk reprice job is missing event context.");
      }

      const jobContext = createDurableJobExecutionContext(jobStore, {
        jobId: claimed.jobId,
        claimOwnerId: input.claimOwnerId,
        claimTtlMs: input.claimTtlMs,
        signal: input.signal,
        throwIfLeaseLost: input.throwIfLeaseLost,
        cancelledMessage: "Bulk reprice job was cancelled.",
        claimLostMessage: "Bulk reprice job claim was lost before the status update completed.",
      });
      const progressCheckpoint = createDurableJobProgressCheckpoint(jobContext, {
        minIntervalMs: 1_000,
        minCompletedDelta: 50,
        minRenewIntervalMs: 5_000,
        completed: (progress: BulkRepriceJobProgress) => progress.completed,
        isTerminal: (progress: BulkRepriceJobProgress) => progress.phase === "completed" || progress.phase === "failed",
      });

      const policy = await resolvePolicy();
      const accountId = claimed.payload.accountId;
      const marketplaceGateway = input.marketplaceListingGatewayForAccount(accountId);
      const inventoryGateway = input.inventorySkuGatewayForAccount(accountId);

      inputRows = await loadInputRows(claimed.payload.inputId);

      const waves = chunkItems(inputRows, policy.chunkSize);
      for (const [waveIndex, wave] of waves.entries()) {
        jobContext.throwIfCancelled();
        const waveUnknown = await runDurableJobSideEffect(
          jobContext,
          () =>
            processBulkRepriceWave({
              db: deps.db,
              jobId: claimed.jobId,
              accountId,
              wave,
              batchId: bulkRepriceWaveBatchId(claimed.jobId, waveIndex),
              marketplaceGateway,
              inventoryGateway,
            }),
          { renewIntervalMs: 5_000, claimLostMessage: "Bulk reprice job claim was lost while applying a wave." },
        );
        unknown += waveUnknown;
        const runningSummary = await summarizeBulkRepriceRowOutcomes(deps.db, { jobId: claimed.jobId });
        latestProgress = jobProgress("processing", runningSummary.total, inputRows.length, "Processed a wave of rows.");
        latestResult = { ...runningSummary, total: inputRows.length };
        await progressCheckpoint.checkpoint(latestProgress, latestResult);
        await defaultLaneYield(policy.yieldIntervalMs);
      }

      const summary = await summarizeBulkRepriceRowOutcomes(deps.db, { jobId: claimed.jobId });
      if (unknown > 0) {
        const message = unknownWarning();
        const progress = jobProgress("failed", summary.total, inputRows.length, message);
        await progressCheckpoint.flush(progress, {
          applied: summary.applied,
          unchanged: summary.unchanged,
          failed: summary.failed,
          total: inputRows.length,
        });
        const failed = await jobStore.fail({
          jobId: claimed.jobId,
          claimOwnerId: input.claimOwnerId,
          progress,
          errorMessage: message,
        });
        if (!failed) throw new Error("Bulk reprice job claim was lost before recording unknown outcomes.");
        return 1;
      }
      const succeeded = await jobStore.complete({
        jobId: claimed.jobId,
        claimOwnerId: input.claimOwnerId,
        progress: jobProgress("completed", inputRows.length, inputRows.length, "Bulk reprice job completed."),
        result: {
          applied: summary.applied,
          unchanged: summary.unchanged,
          failed: summary.failed,
          total: summary.total,
        },
      });
      if (!succeeded) {
        throw new Error("Bulk reprice job claim was lost before completion.");
      }
      return 1;
    } catch (error) {
      if (isDurableJobHandoffError(error, input)) {
        return finishHandoff();
      }
      const message = unknown > 0 ? `${BULK_REPRICE_STOPPED_ERROR} ${unknownWarning()}` : BULK_REPRICE_STOPPED_ERROR;
      const progress = { ...latestProgress, phase: "failed" as const, message };
      if (
        latestResult &&
        !(await jobStore.updateProgress({
          jobId: claimed.jobId,
          claimOwnerId: input.claimOwnerId,
          claimTtlMs: input.claimTtlMs,
          progress,
          result: latestResult,
        }))
      ) {
        return finishHandoff();
      }
      input.onJobFailed?.(error, { jobId: claimed.jobId });
      await jobStore.fail({
        jobId: claimed.jobId,
        claimOwnerId: input.claimOwnerId,
        progress,
        errorMessage: message,
      });
      return 1;
    }
  };

  return {
    resolvePolicy,
    checkCreateJobRateLimit,
    enqueueJob,
    getJob: (jobId) => jobStore.get(jobId),
    listJobEvents: (jobId, afterSequence = 0) => jobStore.listEvents(jobId, afterSequence),
    waitForJobEvents: (jobId, signal) => jobStore.waitForEvents({ jobId, signal }),
    cancelJob,
    listJobRows: (jobId, params = {}) => listBulkRepriceRows(deps.db, { jobId, ...params }),
    getResultsCsv,
    pruneJobRetention: (input = {}) =>
      jobStore.pruneTerminalJobs({
        completedBefore: input.completedBefore ?? new Date(Date.now() - 7 * 24 * 60 * 60 * 1000),
        limit: input.limit,
      }),
    processNextBulkRepriceJob,
  };
}

/**
 * Single wave: resolve identities and eligibility from the local listing
 * read model -> let Marketplace's authoritative append path suppress no-ops ->
 * persist every row's outcome. Isolated per wave so a 250k-row upload never
 * holds more than `chunkSize` rows' worth of resolution state in memory
 * and never blocks the append lock for longer than one chunk (the chunked bulk-append lane).
 */
async function processBulkRepriceWave(params: {
  db: PgQueryable;
  jobId: string;
  accountId: string;
  wave: readonly BulkRepriceInputRow[];
  batchId: string;
  marketplaceGateway: BulkRepriceMarketplaceListingGateway;
  inventoryGateway: BulkRepriceInventorySkuGateway;
}): Promise<number> {
  const { db, jobId, accountId, wave, batchId, marketplaceGateway, inventoryGateway } = params;
  const outcomes: BulkRepriceRowUpsert[] = [];
  let unknown = 0;

  const invalidRows = wave.filter((row) => row.validationErrors.length > 0);
  for (const row of invalidRows) {
    outcomes.push({
      rowNumber: row.rowNumber,
      sellerSku: row.sellerSku,
      listingId: row.listingId,
      requestedPriceAmount: storableMoneyOrNull(row.newPriceAmount),
      resolvedListingId: null,
      previousPriceAmount: null,
      outcome: "failed",
      errorMessage: row.validationErrors.join(" "),
    });
  }

  const candidateRows = wave.filter((row) => row.validationErrors.length === 0);
  const candidateRowByNumber = new Map(candidateRows.map((row) => [row.rowNumber, row] as const));
  const skuOnlyRows = candidateRows.filter((row) => !row.listingId && row.sellerSku);
  const uniqueSkus = [...new Set(skuOnlyRows.map((row) => row.sellerSku as string))];
  const inventoryItemIdBySku = new Map<string, string>();
  const skuFailureReason = new Map<string, string>();

  if (uniqueSkus.length > 0) {
    const resolutions = await inventoryGateway.resolveSellerSkusToInventoryItems(uniqueSkus);
    for (const resolution of resolutions) {
      if (resolution.status === "mapped") {
        inventoryItemIdBySku.set(resolution.sellerSku, resolution.inventoryItemId);
      } else if (resolution.status === "missing") {
        skuFailureReason.set(
          resolution.sellerSku,
          `Seller SKU '${resolution.sellerSku}' is not registered for this account.`,
        );
      } else if (resolution.status === "ambiguous") {
        skuFailureReason.set(
          resolution.sellerSku,
          `Seller SKU '${resolution.sellerSku}' maps to more than one item for this account.`,
        );
      } else {
        skuFailureReason.set(
          resolution.sellerSku,
          `Seller SKU '${resolution.sellerSku}' is registered but has no matching inventory item.`,
        );
      }
    }
  }

  const directListingIds = [
    ...new Set(candidateRows.filter((row) => row.listingId).map((row) => row.listingId as string)),
  ];
  const resolvedInventoryItemIds = [...new Set(inventoryItemIdBySku.values())];

  const listingsByListingId = new Map<
    string,
    {
      listing_id: string;
      inventory_item_id: string | null;
      price_amount: string;
      price_currency_code: string | null;
      status: string;
    }
  >();
  const listingsByInventoryItemId = new Map<
    string,
    {
      listing_id: string;
      inventory_item_id: string | null;
      price_amount: string;
      price_currency_code: string | null;
      status: string;
    }
  >();

  if (directListingIds.length > 0 || resolvedInventoryItemIds.length > 0) {
    const result = await db.query<{
      listing_id: string;
      inventory_item_id: string | null;
      price_amount: string;
      price_currency_code: string | null;
      status: string;
    }>(
      `SELECT listing_id, inventory_item_id, price_amount::text AS price_amount, price_currency_code, status
       FROM pricing_market_listing_inputs
       WHERE seller_account_id = $1
         AND (listing_id = ANY($2::text[]) OR inventory_item_id = ANY($3::text[]))`,
      [accountId, directListingIds, resolvedInventoryItemIds],
    );
    for (const row of result.rows) {
      listingsByListingId.set(row.listing_id, row);
      if (row.inventory_item_id) {
        listingsByInventoryItemId.set(row.inventory_item_id, row);
      }
    }
  }

  const updatesByListingId = new Map<string, { rowNumber: number; priceAmount: string; priceCurrencyCode: string }>();
  const claimedListingIds = new Set<string>();

  for (const row of candidateRows) {
    let listing:
      | { listing_id: string; price_amount: string; price_currency_code: string | null; status: string }
      | undefined;
    let failureMessage: string | null = null;

    if (row.listingId) {
      listing = listingsByListingId.get(row.listingId);
      if (!listing) {
        failureMessage = `Listing '${row.listingId}' was not found for this account.`;
      }
    } else if (row.sellerSku) {
      const inventoryItemId = inventoryItemIdBySku.get(row.sellerSku);
      if (inventoryItemId) {
        listing = listingsByInventoryItemId.get(inventoryItemId);
        if (!listing) {
          failureMessage = `Seller SKU '${row.sellerSku}' has no active listing to reprice.`;
        }
      } else {
        failureMessage = skuFailureReason.get(row.sellerSku) ?? `Seller SKU '${row.sellerSku}' could not be resolved.`;
      }
    }

    if (!listing) {
      outcomes.push({
        rowNumber: row.rowNumber,
        sellerSku: row.sellerSku,
        listingId: row.listingId,
        requestedPriceAmount: row.newPriceAmount,
        resolvedListingId: null,
        previousPriceAmount: null,
        outcome: "failed",
        errorMessage: failureMessage ?? "Row could not be resolved to a listing.",
      });
      continue;
    }

    if (!isEligibleListingStatus(listing.status)) {
      outcomes.push({
        rowNumber: row.rowNumber,
        sellerSku: row.sellerSku,
        listingId: row.listingId,
        requestedPriceAmount: row.newPriceAmount,
        resolvedListingId: listing.listing_id,
        previousPriceAmount: listing.price_amount,
        outcome: "failed",
        errorMessage: `Listing '${listing.listing_id}' is '${listing.status}' and not eligible for repricing.`,
      });
      continue;
    }

    if (!listing.price_currency_code) {
      outcomes.push({
        rowNumber: row.rowNumber,
        sellerSku: row.sellerSku,
        listingId: row.listingId,
        requestedPriceAmount: row.newPriceAmount,
        resolvedListingId: listing.listing_id,
        previousPriceAmount: listing.price_amount,
        outcome: "failed",
        errorMessage: `Listing '${listing.listing_id}' has an incomplete price and needs seller-authored currency.`,
      });
      continue;
    }

    const requestedPrice = normalizeMoney(row.newPriceAmount as string);
    const previousPrice = normalizeMoney(listing.price_amount);

    if (claimedListingIds.has(listing.listing_id)) {
      outcomes.push({
        rowNumber: row.rowNumber,
        sellerSku: row.sellerSku,
        listingId: row.listingId,
        requestedPriceAmount: requestedPrice,
        resolvedListingId: listing.listing_id,
        previousPriceAmount: previousPrice,
        outcome: "failed",
        errorMessage: `Listing '${listing.listing_id}' already has a price update from an earlier row in this upload.`,
      });
      continue;
    }

    claimedListingIds.add(listing.listing_id);
    updatesByListingId.set(listing.listing_id, {
      rowNumber: row.rowNumber,
      priceAmount: requestedPrice,
      priceCurrencyCode: listing.price_currency_code,
    });
  }

  if (updatesByListingId.size > 0) {
    // One batch per job wave plus one target attempt per row, so a re-claimed wave re-sends only unknown targets.
    const updates = [...updatesByListingId.entries()].map(([listingId, entry]) => ({
      listingId,
      priceAmount: entry.priceAmount,
      priceCurrencyCode: entry.priceCurrencyCode,
      idempotencyKey: bulkRepriceTargetKey(jobId, listingId, entry.rowNumber),
    }));
    const outcomeByListingId = await applyBulkRepriceWaveUpdates(marketplaceGateway, { batchId, updates });

    for (const [listingId, entry] of updatesByListingId) {
      const marketplaceOutcome = outcomeByListingId.get(listingId);
      const decision = bulkRepriceRowDecision(marketplaceOutcome);
      if (!decision) {
        unknown += 1;
        continue;
      }
      const rowNumber = entry.rowNumber;
      const sourceRow = candidateRowByNumber.get(rowNumber);
      const previousPrice = normalizeMoney(listingsByListingId.get(listingId)?.price_amount ?? "0");

      outcomes.push({
        rowNumber,
        sellerSku: sourceRow?.sellerSku ?? null,
        listingId: sourceRow?.listingId ?? null,
        requestedPriceAmount: entry.priceAmount,
        resolvedListingId: listingId,
        previousPriceAmount: previousPrice,
        ...decision,
      });
    }
  }

  await upsertBulkRepriceRows(db, { jobId, rows: outcomes });
  return unknown;
}
