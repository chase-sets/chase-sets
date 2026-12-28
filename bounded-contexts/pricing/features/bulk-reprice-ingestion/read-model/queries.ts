import type { PgQueryable } from "@chase-sets/event-core-postgres";

/** `unconfirmed`: the job ended without learning whether the price changed. */
export type BulkRepriceRowOutcome = "applied" | "unchanged" | "failed" | "unconfirmed";

export type BulkRepriceRow = Readonly<{
  job_id: string;
  row_number: number;
  seller_sku: string | null;
  listing_id: string | null;
  requested_price_amount: string | null;
  resolved_listing_id: string | null;
  previous_price_amount: string | null;
  outcome: BulkRepriceRowOutcome;
  error_message: string | null;
  updated_at: string;
}>;

export type BulkRepriceRowUpsert = Readonly<{
  rowNumber: number;
  sellerSku: string | null;
  listingId: string | null;
  requestedPriceAmount: string | null;
  resolvedListingId: string | null;
  previousPriceAmount: string | null;
  outcome: BulkRepriceRowOutcome;
  errorMessage: string | null;
}>;

/**
 * Upserts row outcomes in one statement, however many rows there are. A settled row keeps its result: only a failed
 * row can still turn out applied or unchanged. An unconfirmed row takes whatever is learned later. Rows are locked in
 * file order, so a cancellation and a running wave that write the same rows wait for each other instead of deadlocking.
 */
export async function upsertBulkRepriceRows(
  db: PgQueryable,
  params: Readonly<{ jobId: string; rows: readonly BulkRepriceRowUpsert[] }>,
): Promise<void> {
  if (params.rows.length === 0) {
    return;
  }

  const column = <K extends keyof BulkRepriceRowUpsert>(key: K) => params.rows.map((row) => row[key]);
  await db.query(
    `INSERT INTO pricing_bulk_reprice_rows
       (job_id, row_number, seller_sku, listing_id, requested_price_amount, resolved_listing_id, previous_price_amount, outcome, error_message, updated_at)
     SELECT $1::text, input.*, now()
     FROM unnest($2::integer[], $3::text[], $4::text[], $5::numeric[], $6::text[], $7::numeric[], $8::text[], $9::text[])
       AS input (row_number, seller_sku, listing_id, requested_price_amount, resolved_listing_id, previous_price_amount, outcome, error_message)
     ORDER BY input.row_number
     ON CONFLICT (job_id, row_number) DO UPDATE SET
       seller_sku = EXCLUDED.seller_sku,
       listing_id = EXCLUDED.listing_id,
       requested_price_amount = EXCLUDED.requested_price_amount,
       resolved_listing_id = COALESCE(EXCLUDED.resolved_listing_id, pricing_bulk_reprice_rows.resolved_listing_id),
       previous_price_amount = COALESCE(EXCLUDED.previous_price_amount, pricing_bulk_reprice_rows.previous_price_amount),
       outcome = EXCLUDED.outcome,
       error_message = EXCLUDED.error_message,
       updated_at = now()
     WHERE pricing_bulk_reprice_rows.outcome = 'unconfirmed'
        OR (pricing_bulk_reprice_rows.outcome = 'failed' AND EXCLUDED.outcome IN ('applied', 'unchanged'))`,
    [
      params.jobId,
      column("rowNumber"),
      column("sellerSku"),
      column("listingId"),
      column("requestedPriceAmount"),
      column("resolvedListingId"),
      column("previousPriceAmount"),
      column("outcome"),
      column("errorMessage"),
    ],
  );
}

export async function listBulkRepriceRows(
  db: PgQueryable,
  params: Readonly<{ jobId: string; limit?: number; offset?: number }>,
): Promise<readonly BulkRepriceRow[]> {
  const result = await db.query<BulkRepriceRow>(
    `SELECT job_id, row_number, seller_sku, listing_id,
            requested_price_amount::text AS requested_price_amount,
            resolved_listing_id,
            previous_price_amount::text AS previous_price_amount,
            outcome, error_message, updated_at
     FROM pricing_bulk_reprice_rows
     WHERE job_id = $1
     ORDER BY row_number ASC
     LIMIT $2 OFFSET $3`,
    [params.jobId, params.limit ?? 1_000_000, params.offset ?? 0],
  );
  return result.rows;
}

/** The rows whose result is known, which nothing uncertain may replace. */
export async function listSettledBulkRepriceRowNumbers(
  db: PgQueryable,
  params: Readonly<{ jobId: string }>,
): Promise<ReadonlySet<number>> {
  const result = await db.query<{ row_number: number }>(
    `SELECT row_number FROM pricing_bulk_reprice_rows WHERE job_id = $1 AND outcome <> 'unconfirmed'`,
    [params.jobId],
  );
  return new Set(result.rows.map((row) => Number(row.row_number)));
}

/**
 * What earlier workers left behind for a job: the rows whose result is known, and for the others the listing their price
 * was sent to.
 */
export async function loadEarlierBulkRepriceRows(
  db: PgQueryable,
  params: Readonly<{ jobId: string }>,
): Promise<
  Readonly<{
    settled: ReadonlySet<number>;
    sent: ReadonlyMap<number, Readonly<{ resolvedListingId: string; previousPriceAmount: string | null }>>;
  }>
> {
  const result = await db.query<{
    row_number: number;
    outcome: BulkRepriceRowOutcome;
    resolved_listing_id: string | null;
    previous_price_amount: string | null;
  }>(
    `SELECT row_number, outcome, resolved_listing_id, previous_price_amount::text AS previous_price_amount
     FROM pricing_bulk_reprice_rows
     WHERE job_id = $1`,
    [params.jobId],
  );
  const settled = new Set<number>();
  const sent = new Map<number, Readonly<{ resolvedListingId: string; previousPriceAmount: string | null }>>();
  for (const row of result.rows) {
    if (row.outcome !== "unconfirmed") settled.add(Number(row.row_number));
    else if (row.resolved_listing_id !== null) {
      sent.set(Number(row.row_number), {
        resolvedListingId: row.resolved_listing_id,
        previousPriceAmount: row.previous_price_amount,
      });
    }
  }
  return { settled, sent };
}

export type BulkRepriceRowOutcomeSummary = Readonly<{
  applied: number;
  unchanged: number;
  failed: number;
  /** Rows whose result is known: applied, unchanged and failed. */
  settled: number;
}>;

export async function summarizeBulkRepriceRowOutcomes(
  db: PgQueryable,
  params: Readonly<{ jobId: string }>,
): Promise<BulkRepriceRowOutcomeSummary> {
  const result = await db.query<{ outcome: BulkRepriceRowOutcome; count: string }>(
    `SELECT outcome, COUNT(*)::text AS count
     FROM pricing_bulk_reprice_rows
     WHERE job_id = $1
     GROUP BY outcome`,
    [params.jobId],
  );
  const byOutcome = new Map(result.rows.map((row) => [row.outcome, Number(row.count)]));
  const applied = byOutcome.get("applied") ?? 0;
  const unchanged = byOutcome.get("unchanged") ?? 0;
  const failed = byOutcome.get("failed") ?? 0;
  return { applied, unchanged, failed, settled: applied + unchanged + failed };
}

export type BulkRepriceCreateRateLimitDecision = Readonly<{
  limited: boolean;
  count: number;
  limit: number;
  retryAfterSeconds: number;
}>;

/**
 * Atomically increments the feature-owned create-request bucket. The policy
 * supplies the effective m110 rule; Postgres supplies the cross-replica
 * counter because the repo has no shared rate-limit bucket service.
 */
export async function checkBulkRepriceCreateRateLimit(
  db: PgQueryable,
  params: Readonly<{ accountId: string; max: number; windowMs: number }>,
): Promise<BulkRepriceCreateRateLimitDecision> {
  const result = await db.query<{ request_count: number | string; retry_after_seconds: number | string }>(
    `WITH bucket AS (
       INSERT INTO pricing_bulk_reprice_create_rate_limit_buckets
         (account_id, request_count, window_started_at, updated_at)
       VALUES ($1, 1, now(), now())
       ON CONFLICT (account_id) DO UPDATE SET
         request_count = CASE
           WHEN pricing_bulk_reprice_create_rate_limit_buckets.window_started_at
             + ($2::text || ' milliseconds')::interval <= now() THEN 1
           ELSE pricing_bulk_reprice_create_rate_limit_buckets.request_count + 1
         END,
         window_started_at = CASE
           WHEN pricing_bulk_reprice_create_rate_limit_buckets.window_started_at
             + ($2::text || ' milliseconds')::interval <= now() THEN now()
           ELSE pricing_bulk_reprice_create_rate_limit_buckets.window_started_at
         END,
         updated_at = now()
       RETURNING request_count, window_started_at
     )
     SELECT request_count,
            GREATEST(
              CEIL(EXTRACT(EPOCH FROM (window_started_at + ($2::text || ' milliseconds')::interval - now())))::integer,
              1
            ) AS retry_after_seconds
     FROM bucket`,
    [params.accountId, params.windowMs],
  );
  const count = Number(result.rows[0]?.request_count ?? 1);
  return {
    limited: count > params.max,
    count,
    limit: params.max,
    retryAfterSeconds: Number(result.rows[0]?.retry_after_seconds ?? 1),
  };
}
