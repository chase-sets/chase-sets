import type { MarketplaceBulkListingPriceUpdateInput } from "../../../support/request-support/marketplace-listings";
import { createHash } from "node:crypto";
import {
  isPgRetryableTransientError,
  withPgTransaction,
  type PgQueryable,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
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
import { normalizeMoneyAmount } from "@chase-sets/primitives/money";
import {
  applyBulkRepriceWaveUpdates,
  bulkRepriceRowDecision,
  storableMoneyOrNull,
  unresolvedBulkRepriceRow,
  type BulkRepriceSentRow,
} from "./wave-outcomes";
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
  listSettledBulkRepriceRowNumbers,
  loadEarlierBulkRepriceRows,
  summarizeBulkRepriceRowOutcomes,
  upsertBulkRepriceRows,
  type BulkRepriceRowOutcomeSummary,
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
  /** Every item the SKU stands for: stock of one product can be kept as several items. */
  | Readonly<{ sellerSku: string; status: "mapped"; inventoryItemIds: readonly string[] }>;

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
  /**
   * How many attempts gave the job back after a passing error. When that is all of them, no worker died while it was
   * sending, and every row that was sent is stored.
   */
  returnedAttempts?: number;
}>;

export type BulkRepriceJobResult = Readonly<{
  applied: number;
  unchanged: number;
  failed: number;
  /** Rows the job ended without a known result for. The four counts of an ended job add up to `total`. */
  unconfirmed: number;
  total: number;
}>;

export type BulkRepriceJob = DurableJobRecord<BulkRepriceJobPayload, BulkRepriceJobProgress, BulkRepriceJobResult>;
export type BulkRepriceJobStatus = DurableJobPublicSnapshot<BulkRepriceJobProgress, BulkRepriceJobResult>;

export function toBulkRepriceJobStatus(job: BulkRepriceJob): BulkRepriceJobStatus {
  return toDurableJobPublicSnapshot(job);
}

const BULK_REPRICE_JOB_KIND = "bulk-reprice";

type BulkRepriceRuntimeDeps = Readonly<{ db: PgTransactionalPool }>;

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

function isEndedJob(job: Pick<BulkRepriceJob, "status">): boolean {
  return job.status === "completed" || job.status === "failed";
}

/** The counts of an ended job: a row without a known result is unconfirmed. */
function endedJobResult(summary: BulkRepriceRowOutcomeSummary, total: number): BulkRepriceJobResult {
  const { applied, unchanged, failed, settled } = summary;
  return { applied, unchanged, failed, unconfirmed: Math.max(total - settled, 0), total };
}

const BULK_REPRICE_CANCELLED_ERROR = "Bulk reprice job was cancelled by the seller.";
const BULK_REPRICE_CANCELLED_PROGRESS = "Cancelled by account.";
const BULK_REPRICE_CANCELLED_ROW = "Row was not processed because the bulk reprice job was cancelled.";
const BULK_REPRICE_STOPPED_ROW = "We stopped before this row and didn't change its price. You can upload it again.";
/** What the seller reads when every row was tried but some results are not known. */
const BULK_REPRICE_UNCONFIRMED_ERROR =
  "We couldn't confirm every price. Download the results to see which listings to check.";
/** What the seller reads when a job stops. The error behind it is only logged. */
const BULK_REPRICE_STOPPED_ERROR =
  "We couldn't finish updating these prices. Download the results to see what changed, then upload the rest again.";
/** What the seller reads once later results have settled everything one of the two messages above was about. */
const BULK_REPRICE_SETTLED_ERROR = "Every price now has a result. Download the results to see what changed.";

/** The message stored when a job ended, brought up to date with what its rows say now. */
function endedJobMessage(message: string | null, result: BulkRepriceJobResult): string | null {
  const settled =
    result.unconfirmed === 0 &&
    (message === BULK_REPRICE_UNCONFIRMED_ERROR || (message === BULK_REPRICE_STOPPED_ERROR && result.failed === 0));
  return settled ? BULK_REPRICE_SETTLED_ERROR : message;
}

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

type BulkRepriceListing = Readonly<{
  listing_id: string;
  inventory_item_id: string | null;
  price_amount: string;
  price_currency_code: string | null;
  status: string;
}>;

/**
 * The listing a SKU's price is meant for. Only listings that can be repriced count; when there are several, the file has
 * to name one, because a guess could price the wrong one.
 */
function listingForSellerSku(
  sellerSku: string,
  listings: readonly BulkRepriceListing[],
): Readonly<{ listing: BulkRepriceListing } | { failureMessage: string }> {
  const eligible = listings.filter((listing) => isEligibleListingStatus(listing.status));
  if (eligible.length > 1) {
    const ids = eligible.map((listing) => listing.listing_id).sort();
    return {
      failureMessage: `Seller SKU '${sellerSku}' has ${ids.length} listings you can reprice. Use the listing ID instead: ${ids.join(", ")}.`,
    };
  }
  // None can be repriced: the reason names the listing the seller can still bring back.
  const listing = eligible[0] ?? listings.find((candidate) => candidate.status !== "withdrawn") ?? listings.at(-1);
  return listing ? { listing } : { failureMessage: `Seller SKU '${sellerSku}' has no active listing to reprice.` };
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
    /** Told a passing error after which the job waits for its next attempt. */
    onJobRetried?: (error: unknown, job: Readonly<{ jobId: string; attempt: number }>) => void;
    signal?: AbortSignal;
    throwIfLeaseLost?: () => void;
  }) => Promise<number>;
}>;

export function createBulkRepriceIngestionRuntime(deps: BulkRepriceRuntimeDeps): BulkRepriceIngestionServices {
  const jobStoreOn = (queryable: PgQueryable) =>
    createPostgresDurableJobStore<BulkRepriceJobPayload, BulkRepriceJobProgress, BulkRepriceJobResult>(
      queryable,
      { jobsTable: "pricing_bulk_reprice_jobs", eventsTable: "pricing_bulk_reprice_job_events" },
      {
        // Workers kept stopping before they could end the job, so nobody else gives its rows their results. The store
        // calls this in the transaction that ends the job.
        onClaimExhausted: async (db, job) => {
          const { sent } = await loadEarlierBulkRepriceRows(db, { jobId: job.jobId });
          const inputRows = await loadInputRows(job.payload.inputId, db);
          const allSentRowsStored = job.progress.returnedAttempts === job.attemptCount;
          const summary = await settleUnresolvedRows(db, job, inputRows, {
            sent,
            notSentMessage: (index) =>
              allSentRowsStored && !sent.has(inputRows[index]!.rowNumber) ? BULK_REPRICE_STOPPED_ROW : null,
          });
          await writeEndedJob(db, job, summary, BULK_REPRICE_STOPPED_ERROR, BULK_REPRICE_STOPPED_ERROR);
        },
      },
    );
  const jobStore = jobStoreOn(deps.db);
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

  async function loadInputRows(inputId: string, db: PgQueryable = deps.db): Promise<readonly BulkRepriceInputRow[]> {
    const inputResult = await db.query<{ rows: unknown }>(
      `SELECT rows FROM pricing_bulk_reprice_job_inputs WHERE input_id = $1`,
      [inputId],
    );
    return (
      typeof inputResult.rows[0]?.rows === "string"
        ? JSON.parse(inputResult.rows[0].rows as string)
        : (inputResult.rows[0]?.rows ?? [])
    ) as BulkRepriceInputRow[];
  }

  /**
   * Gives every row that has no known result one, once its job ends. `sent` holds what the worker that ends the job
   * knew about the prices it sent, and `notSentMessage` answers for a row whose price was certainly never sent.
   */
  async function settleUnresolvedRows(
    db: PgQueryable,
    job: Pick<BulkRepriceJob, "jobId">,
    inputRows: readonly BulkRepriceInputRow[],
    known: Readonly<{
      sent?: ReadonlyMap<number, BulkRepriceSentRow>;
      notSentMessage?: (index: number) => string | null;
    }> = {},
  ): Promise<BulkRepriceRowOutcomeSummary> {
    const settled = await listSettledBulkRepriceRowNumbers(db, { jobId: job.jobId });
    const rows = inputRows.flatMap((row, index) =>
      settled.has(row.rowNumber)
        ? []
        : [
            unresolvedBulkRepriceRow(row, {
              sent: known.sent?.get(row.rowNumber),
              notSentMessage: known.notSentMessage?.(index) ?? null,
            }),
          ],
    );
    await upsertBulkRepriceRows(db, { jobId: job.jobId, rows });
    return summarizeBulkRepriceRowOutcomes(db, { jobId: job.jobId });
  }

  async function writeEndedJob(
    db: PgQueryable,
    job: BulkRepriceJob,
    summary: BulkRepriceRowOutcomeSummary,
    message: string,
    errorMessage: string,
  ) {
    const total = job.payload.rowCount;
    await db.query(
      `UPDATE pricing_bulk_reprice_jobs
       SET progress = $2::jsonb,
           result = $3::jsonb,
           error_message = $4,
           updated_at = now()
       WHERE job_id = $1
         AND status = 'failed'`,
      [
        job.jobId,
        JSON.stringify(jobProgress("failed", summary.settled, total, message)),
        JSON.stringify(endedJobResult(summary, total)),
        errorMessage,
      ],
    );
  }

  /** An ended job's counts and message follow its rows, so they include a result that arrived after the job ended. */
  async function withRowCounts(job: BulkRepriceJob): Promise<BulkRepriceJob> {
    if (!isEndedJob(job)) return job;
    const summary = await summarizeBulkRepriceRowOutcomes(deps.db, { jobId: job.jobId });
    const total = job.payload.rowCount;
    const result = endedJobResult(summary, total);
    const message = endedJobMessage(job.progress.message, result);
    return {
      ...job,
      progress: { ...job.progress, completed: summary.settled, total, message },
      result,
      errorMessage: endedJobMessage(job.errorMessage, result),
    };
  }

  async function getJob(jobId: string): Promise<BulkRepriceJob | null> {
    const job = await jobStore.get(jobId);
    return job && withRowCounts(job);
  }

  async function settleCancelledRows(
    db: PgQueryable,
    job: BulkRepriceJob,
    inputRows: readonly BulkRepriceInputRow[],
    known: Parameters<typeof settleUnresolvedRows>[3] = {},
  ) {
    const neverStarted = job.startedAt === null && job.attemptCount === 0;
    return settleUnresolvedRows(db, job, inputRows, {
      ...known,
      ...(neverStarted ? { notSentMessage: () => BULK_REPRICE_CANCELLED_ROW } : {}),
    });
  }

  /**
   * Cancels an active job and gives every row its result in one transaction, so a failure in between leaves the job
   * active. The rows come first: the cancellation event then carries their counts.
   */
  async function cancelActiveJob(jobId: string, inputRows: readonly BulkRepriceInputRow[]) {
    return withPgTransaction(deps.db, async (client) => {
      // The store gets only the client's query: a pg client also has connect(), which it would take for a pool's.
      const db: PgQueryable = { query: client.query.bind(client) };
      const store = jobStoreOn(db);
      const active = await db.query(
        `SELECT job_id FROM pricing_bulk_reprice_jobs
         WHERE job_id = $1 AND status IN ('queued', 'running')
         FOR UPDATE`,
        [jobId],
      );
      // The locked record, not the read before it, proves whether a worker could have sent updates.
      const job = active.rows.length > 0 ? await store.get(jobId) : null;
      if (!job) return null;
      const summary = await settleCancelledRows(db, job, inputRows);
      const total = job.payload.rowCount;
      await db.query(`UPDATE pricing_bulk_reprice_jobs SET result = $2::jsonb WHERE job_id = $1`, [
        jobId,
        JSON.stringify(endedJobResult(summary, total)),
      ]);
      return store.cancel({
        jobId,
        progress: jobProgress("failed", summary.settled, total, BULK_REPRICE_CANCELLED_PROGRESS),
        errorMessage: BULK_REPRICE_CANCELLED_ERROR,
        allowedStatuses: ["queued", "running"],
      });
    });
  }

  /** Adds what is now known about the rows of a job that is already cancelled. */
  async function finalizeCancelledJob(
    job: BulkRepriceJob,
    inputRows: readonly BulkRepriceInputRow[],
    known: Parameters<typeof settleUnresolvedRows>[3] = {},
  ) {
    const summary = await settleCancelledRows(deps.db, job, inputRows, known);
    await writeEndedJob(deps.db, job, summary, BULK_REPRICE_CANCELLED_PROGRESS, BULK_REPRICE_CANCELLED_ERROR);
    return (await getJob(job.jobId)) ?? job;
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
    const adopt = async (job: BulkRepriceJob) => {
      if (job.payload.accountId !== params.accountId || job.payload.rowsHash !== attempt?.rowsHash) {
        throw new BulkRepriceAttemptConflictError();
      }
      return withRowCounts(job);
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
    const inputRows = await loadInputRows(job.payload.inputId);
    const cancelled = await cancelActiveJob(jobId, inputRows);
    if (cancelled) return withRowCounts(cancelled);
    // A cancel whose response was lost converges on the recorded cancellation instead of failing.
    const current = await jobStore.get(jobId);
    if (current?.status === "failed" && current.errorMessage === BULK_REPRICE_CANCELLED_ERROR) {
      return finalizeCancelledJob(current, inputRows);
    }
    throw new BulkRepriceIngestionDomainError("Bulk reprice job could not be cancelled.");
  };

  /** The rows of an ended job include one for every row of its file, those of an active job only the known results. */
  const listJobRows: BulkRepriceIngestionServices["listJobRows"] = async (jobId, params = {}) => {
    const job = await jobStore.get(jobId);
    if (!job) return listBulkRepriceRows(deps.db, { jobId, ...params });
    const ended = isEndedJob(job);
    const rows = (await listBulkRepriceRows(deps.db, { jobId })).filter(
      (row) => ended || row.outcome !== "unconfirmed",
    );
    if (ended && rows.length < job.payload.rowCount) {
      // An older release ended this job and left out the rows it had no result for.
      const stored = new Set(rows.map((row) => row.row_number));
      for (const inputRow of await loadInputRows(job.payload.inputId)) {
        if (stored.has(inputRow.rowNumber)) continue;
        const row = unresolvedBulkRepriceRow(inputRow, { notSentMessage: null });
        rows.push({
          job_id: jobId,
          row_number: row.rowNumber,
          seller_sku: row.sellerSku,
          listing_id: row.listingId,
          requested_price_amount: row.requestedPriceAmount,
          resolved_listing_id: null,
          previous_price_amount: null,
          outcome: row.outcome,
          error_message: row.errorMessage,
          updated_at: job.updatedAt,
        });
      }
      rows.sort((left, right) => left.row_number - right.row_number);
    }
    const offset = params.offset ?? 0;
    return rows.slice(offset, params.limit === undefined ? undefined : offset + params.limit);
  };

  const getResultsCsv: BulkRepriceIngestionServices["getResultsCsv"] = async (jobId) =>
    buildBulkRepriceResultsCsv(await listJobRows(jobId));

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
    let latestProgress = claimed.progress;
    let startedRows = 0;
    let wave: Promise<void> = Promise.resolve();
    let waveRunning = false;
    const sent = new Map<number, BulkRepriceSentRow>();
    // Only the claim that started the job knows that no earlier worker sent the rows it did not reach.
    const firstClaim = claimed.startedAt === claimed.updatedAt;
    const knownRows = async (notReachedMessage: string, onlyClaim = firstClaim) => {
      if (inputRows.length === 0) inputRows = await loadInputRows(claimed.payload.inputId);
      return {
        sent,
        notSentMessage: (index: number) => (onlyClaim && index >= startedRows ? notReachedMessage : null),
      };
    };
    const finishHandoff = async () => {
      const current = await jobStore.get(claimed.jobId);
      if (current?.status === "failed" && current.errorMessage === BULK_REPRICE_CANCELLED_ERROR) {
        // The wave that was running when the claim was lost may still settle its rows.
        await wave.catch(() => undefined);
        // Another worker may have had the job between this claim and the cancellation.
        const onlyClaim = firstClaim && current.attemptCount === claimed.attemptCount;
        const known = await knownRows(BULK_REPRICE_CANCELLED_ROW, onlyClaim);
        await finalizeCancelledJob(current, inputRows, known);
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
      const earlier = firstClaim ? null : await loadEarlierBulkRepriceRows(deps.db, { jobId: claimed.jobId });

      const waves = chunkItems(inputRows, policy.chunkSize);
      for (const [waveIndex, waveRows] of waves.entries()) {
        jobContext.throwIfCancelled();
        const openRows = earlier ? waveRows.filter((row) => !earlier.settled.has(row.rowNumber)) : waveRows;
        if (openRows.length === 0) continue;
        await runDurableJobSideEffect(
          jobContext,
          () => {
            startedRows += waveRows.length;
            wave = processBulkRepriceWave({
              db: deps.db,
              jobId: claimed.jobId,
              accountId,
              wave: openRows,
              batchId: bulkRepriceWaveBatchId(claimed.jobId, waveIndex),
              earlierSent: earlier?.sent,
              sent,
              marketplaceGateway,
              inventoryGateway,
            });
            waveRunning = true;
            return wave.finally(() => {
              waveRunning = false;
            });
          },
          { renewIntervalMs: 5_000, claimLostMessage: "Bulk reprice job claim was lost while applying a wave." },
        );
        const { settled, ...counts } = await summarizeBulkRepriceRowOutcomes(deps.db, { jobId: claimed.jobId });
        latestProgress = jobProgress("processing", settled, inputRows.length, "Processed a wave of rows.");
        await progressCheckpoint.checkpoint(latestProgress, { ...counts, unconfirmed: 0, total: inputRows.length });
        await defaultLaneYield(policy.yieldIntervalMs);
      }

      let summary = await summarizeBulkRepriceRowOutcomes(deps.db, { jobId: claimed.jobId });
      if (summary.settled < inputRows.length) {
        await jobContext.renew();
        summary = await settleUnresolvedRows(deps.db, claimed, inputRows, { sent });
      }
      const result = endedJobResult(summary, inputRows.length);
      if (result.unconfirmed > 0) {
        const message = BULK_REPRICE_UNCONFIRMED_ERROR;
        const progress = jobProgress("failed", summary.settled, inputRows.length, message);
        await progressCheckpoint.flush(progress, result);
        const failed = await jobStore.fail({
          jobId: claimed.jobId,
          claimOwnerId: input.claimOwnerId,
          progress,
          errorMessage: message,
        });
        if (!failed) throw new Error("Bulk reprice job claim was lost before recording unconfirmed rows.");
        return 1;
      }
      const succeeded = await jobStore.complete({
        jobId: claimed.jobId,
        claimOwnerId: input.claimOwnerId,
        progress: jobProgress("completed", inputRows.length, inputRows.length, "Bulk reprice job completed."),
        result,
      });
      if (!succeeded) {
        throw new Error("Bulk reprice job claim was lost before completion.");
      }
      return 1;
    } catch (error) {
      if (isDurableJobHandoffError(error, input)) {
        return finishHandoff();
      }
      const claim = { jobId: claimed.jobId, claimOwnerId: input.claimOwnerId, claimTtlMs: input.claimTtlMs };
      // A worker that lost the job leaves its rows to the one that has it now.
      if (!(await jobStore.renewClaim(claim))) return finishHandoff();
      if (isPgRetryableTransientError(error)) {
        // The store counts the attempts: after the last one it ends the job and gives every row its result.
        const { returnedAttempts = 0, ...earlierProgress } = claimed.progress;
        const allReturned = !waveRunning && returnedAttempts === claimed.attemptCount - 1;
        const released = await jobStore.releaseClaim({
          jobId: claimed.jobId,
          claimOwnerId: input.claimOwnerId,
          progress: {
            ...(latestProgress === claimed.progress ? earlierProgress : latestProgress),
            ...(allReturned ? { returnedAttempts: claimed.attemptCount } : {}),
          },
        });
        if (!released) return finishHandoff();
        input.onJobRetried?.(error, { jobId: claimed.jobId, attempt: claimed.attemptCount });
        return 1;
      }
      input.onJobFailed?.(error, { jobId: claimed.jobId });
      const known = await knownRows(BULK_REPRICE_STOPPED_ROW);
      const summary = await settleUnresolvedRows(deps.db, claimed, inputRows, known);
      const message = BULK_REPRICE_STOPPED_ERROR;
      const total = claimed.payload.rowCount;
      const progress = { ...latestProgress, phase: "failed" as const, completed: summary.settled, total, message };
      if (!(await jobStore.updateProgress({ ...claim, progress, result: endedJobResult(summary, total) }))) {
        return finishHandoff();
      }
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
    getJob,
    listJobEvents: (jobId, afterSequence = 0) => jobStore.listEvents(jobId, afterSequence),
    waitForJobEvents: (jobId, signal) => jobStore.waitForEvents({ jobId, signal }),
    cancelJob,
    listJobRows,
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
  /** The listing an earlier attempt sent a row's price to, without learning the result. */
  earlierSent?: Awaited<ReturnType<typeof loadEarlierBulkRepriceRows>>["sent"];
  /** The rows sent to Marketplace whose result is not known yet. */
  sent: Map<number, BulkRepriceSentRow>;
  marketplaceGateway: BulkRepriceMarketplaceListingGateway;
  inventoryGateway: BulkRepriceInventorySkuGateway;
}): Promise<void> {
  const { db, jobId, accountId, wave, batchId, earlierSent, sent, marketplaceGateway, inventoryGateway } = params;
  let outcomes: BulkRepriceRowUpsert[] = [];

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
  const skuOnlyRows = candidateRows.filter(
    (row) => !row.listingId && row.sellerSku && !earlierSent?.has(row.rowNumber),
  );
  const uniqueSkus = [...new Set(skuOnlyRows.map((row) => row.sellerSku as string))];
  const inventoryItemIdsBySku = new Map<string, readonly string[]>();
  const skuFailureReason = new Map<string, string>();

  if (uniqueSkus.length > 0) {
    const resolutions = await inventoryGateway.resolveSellerSkusToInventoryItems(uniqueSkus);
    for (const resolution of resolutions) {
      if (resolution.status === "mapped") {
        inventoryItemIdsBySku.set(resolution.sellerSku, resolution.inventoryItemIds);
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
    ...new Set(
      candidateRows.flatMap((row) => earlierSent?.get(row.rowNumber)?.resolvedListingId ?? row.listingId ?? []),
    ),
  ];
  const resolvedInventoryItemIds = [...new Set([...inventoryItemIdsBySku.values()].flat())];

  const listingsByListingId = new Map<string, BulkRepriceListing>();
  const listingsByInventoryItemId = new Map<string, BulkRepriceListing[]>();

  if (directListingIds.length > 0 || resolvedInventoryItemIds.length > 0) {
    const result = await db.query<BulkRepriceListing>(
      `SELECT listing_id, inventory_item_id, price_amount::text AS price_amount, price_currency_code, status
       FROM pricing_market_listing_inputs
       WHERE seller_account_id = $1
         AND (listing_id = ANY($2::text[]) OR inventory_item_id = ANY($3::text[]))
       ORDER BY listing_id`,
      [accountId, directListingIds, resolvedInventoryItemIds],
    );
    for (const row of result.rows) {
      listingsByListingId.set(row.listing_id, row);
      if (row.inventory_item_id) {
        const listings = listingsByInventoryItemId.get(row.inventory_item_id);
        if (listings) listings.push(row);
        else listingsByInventoryItemId.set(row.inventory_item_id, [row]);
      }
    }
  }

  const updatesByListingId = new Map<string, { rowNumber: number; priceAmount: string; priceCurrencyCode: string }>();
  const claimedListingIds = new Set<string>();

  for (const row of candidateRows) {
    let listing: BulkRepriceListing | undefined;
    let failureMessage: string | null = null;
    const earlierSentRow = earlierSent?.get(row.rowNumber);

    if (earlierSentRow) {
      listing = listingsByListingId.get(earlierSentRow.resolvedListingId);
      // Its price may have changed, so only Marketplace can say that this row failed. When the same request cannot be
      // made again, the row stays unconfirmed. None of the checks below applies to a row that passes here.
      if (!listing?.price_currency_code || claimedListingIds.has(listing.listing_id)) continue;
    } else if (row.listingId) {
      listing = listingsByListingId.get(row.listingId);
      if (!listing) {
        failureMessage = `Listing '${row.listingId}' was not found for this account.`;
      }
    } else if (row.sellerSku) {
      const inventoryItemIds = inventoryItemIdsBySku.get(row.sellerSku);
      if (inventoryItemIds) {
        const found = listingForSellerSku(
          row.sellerSku,
          inventoryItemIds.flatMap((itemId) => listingsByInventoryItemId.get(itemId) ?? []),
        );
        if ("listing" in found) listing = found.listing;
        else failureMessage = found.failureMessage;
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

    if (!earlierSentRow && !isEligibleListingStatus(listing.status)) {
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
    for (const [listingId, entry] of updatesByListingId) {
      const previousPrice = normalizeMoney(listingsByListingId.get(listingId)?.price_amount ?? "0");
      // After an earlier attempt the listing may already have the new price.
      sent.set(
        entry.rowNumber,
        earlierSent?.get(entry.rowNumber) ?? { resolvedListingId: listingId, previousPriceAmount: previousPrice },
      );
    }
    // These results do not depend on Marketplace, so a call that fails must not lose them. The listing each price goes to
    // is kept too: a later attempt then asks about the same one, even when the SKU stands for another by that time.
    const sending = [...updatesByListingId.values()].map(({ rowNumber }) =>
      unresolvedBulkRepriceRow(candidateRowByNumber.get(rowNumber)!, {
        sent: sent.get(rowNumber),
        notSentMessage: null,
      }),
    );
    await upsertBulkRepriceRows(db, { jobId, rows: [...outcomes, ...sending] });
    outcomes = [];
    const outcomeByListingId = await applyBulkRepriceWaveUpdates(marketplaceGateway, { batchId, updates });

    for (const [listingId, entry] of updatesByListingId) {
      const rowNumber = entry.rowNumber;
      const answer = outcomeByListingId.get(listingId);
      // Marketplace also answers "conflict" when the first request under this key was another one, for example in the
      // listing's earlier currency. That one may have changed the price.
      if (earlierSent?.has(rowNumber) && answer?.outcome === "conflict") continue;
      const decision = bulkRepriceRowDecision(answer);
      const sentRow = sent.get(rowNumber);
      if (!decision || !sentRow) continue;
      const sourceRow = candidateRowByNumber.get(rowNumber);

      outcomes.push({
        rowNumber,
        sellerSku: sourceRow?.sellerSku ?? null,
        listingId: sourceRow?.listingId ?? null,
        requestedPriceAmount: entry.priceAmount,
        ...sentRow,
        ...decision,
      });
    }
  }

  await upsertBulkRepriceRows(db, { jobId, rows: outcomes });
  for (const row of outcomes) sent.delete(row.rowNumber);
}
