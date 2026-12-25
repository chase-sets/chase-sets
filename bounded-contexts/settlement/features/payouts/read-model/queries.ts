import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { payoutUtcMonthWindow } from "../domain/domain";
import { PAYOUT_SUMMARY_HARD_CAP } from "./payout-summary";

export type SettlementPayoutRow = Readonly<{
  payout_id: string;
  account_id: string;
  /** Historical storage alias for requested_amount. */
  amount: string;
  requested_amount: string;
  fee_amount: string;
  net_amount: string;
  currency_code: string;
  destination_reference: string | null;
  note: string | null;
  display_reference: string;
  status: string;
  provider_transfer_reference: string | null;
  provider_payout_reference: string | null;
  provider_status: string | null;
  provider_failure_code: string | null;
  provider_failure_message: string | null;
  requested_at: string;
  updated_at: string;
  sent_at: string | null;
  completed_at: string | null;
  failed_at: string | null;
  failure_reason: string | null;
  last_provider_event_at: string | null;
  last_reconciled_at: string | null;
  retry_count: number;
  next_retry_at: string | null;
  retry_reason: string | null;
  /** Settlement-owned operations signals returned by reconciliation reads. */
  operations_state?: "retry-queued" | "needs-provider-reference" | "ready-to-reconcile" | "review";
  operations_severity?: "critical" | "warning" | "normal";
  /** Summary reads only: whether a failed payout's money is back in the wallet. */
  money_returned?: boolean;
  /** Summary reads only: when the pause a failed payout puts on new requests ends. */
  request_pause_ends_at?: string | null;
}>;

export type SettlementPayoutRiskSummaryRow = Readonly<{
  failed_payout_count: number;
  stale_requested_payout_count: number;
  in_transit_payout_count: number;
  /** When the pause after the latest counted failed payout ends; null when none is counted. */
  recent_failure_pause_ends_at: string | null;
}>;

export type SettlementProviderIdempotencyKeyRow = Readonly<{
  operation_key: string;
  provider_name: string;
  operation_kind: string;
  account_id: string | null;
  payout_id: string | null;
  provider_object_reference: string | null;
  idempotency_key: string;
  created_at: string;
}>;

export type SettlementProviderOperationRow = Readonly<{
  operation_key: string;
  provider_name: string;
  operation_kind: string;
  account_id: string | null;
  payout_id: string | null;
  idempotency_key: string;
  request_json: unknown;
  status: string;
  provider_object_reference: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}>;

export type SettlementReconciliationRunRow = Readonly<{
  reconciliation_run_id: string;
  kind: string;
  checked_count: number;
  reconciled_count: number;
  ignored_count: number;
  skipped_count: number;
  error_count: number;
  status: string;
  summary: unknown;
  started_at: string;
  completed_at: string;
}>;

const payoutColumns = `
    payout_id,
    account_id,
    amount::text AS amount,
    requested_amount::text AS requested_amount,
    fee_amount::text AS fee_amount,
    net_amount::text AS net_amount,
    currency_code,
    destination_reference,
    note,
    display_reference,
    status,
    provider_transfer_reference,
    provider_payout_reference,
    provider_status,
    provider_failure_code,
    provider_failure_message,
    requested_at,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS updated_at,
    sent_at,
    completed_at,
    to_char(failed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS failed_at,
    failure_reason,
    last_provider_event_at,
    last_reconciled_at,
    retry_count,
    next_retry_at,
    retry_reason`;

const payoutSelect = `
  SELECT${payoutColumns}
  FROM settlement_payout_pages
`;

/** How long a failed payout pauses new requests. */
const failedPayoutPause = "INTERVAL '7 days'";

/** What the wallet still holds of a payout: its debits less the credits that returned them. */
const payoutWalletHolding = `(
      SELECT COALESCE(SUM(CASE entry.direction WHEN 'debit' THEN entry.amount ELSE -entry.amount END), 0)
      FROM settlement_ledger_entry_pages entry
      WHERE entry.payout_id = settlement_payout_pages.payout_id
    )`;

/**
 * The summary's rows. A failed payout also says whether its money is back in the wallet and when the pause it puts
 * on new requests ends, so the summary can stop pointing the seller at it.
 */
const payoutSummarySelect = `
  SELECT${payoutColumns},
    (status = 'failed' AND 0 >= ${payoutWalletHolding}) AS money_returned,
    CASE
      WHEN status = 'failed'
      THEN to_char((updated_at + ${failedPayoutPause}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
    END AS request_pause_ends_at
  FROM settlement_payout_pages
`;

export async function listPayouts(
  db: PgQueryable,
  params: Readonly<{ accountId: string; limit?: number; offset?: number }>,
): Promise<{ items: SettlementPayoutRow[]; total: number }> {
  const limit = Math.max(1, Math.min(params.limit ?? 50, 250));
  const offset = Math.max(0, params.offset ?? 0);

  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM settlement_payout_pages
       WHERE account_id = $1`,
      [params.accountId],
    ),
    db.query<SettlementPayoutRow>(
      `${payoutSelect}
       WHERE account_id = $1
       ORDER BY settlement_payout_pages.updated_at DESC, payout_id DESC
       LIMIT $2 OFFSET $3`,
      [params.accountId, limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows,
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

/**
 * Loads the account payout state for the Settlement summary. The count is an
 * independent aggregate, so callers can distinguish a complete read from a
 * deliberately bounded read instead of publishing a partial answer.
 */
export async function listPayoutSummaryRows(
  db: PgQueryable,
  accountId: string,
): Promise<{
  items: SettlementPayoutRow[];
  total: number;
  completeness:
    | { kind: "complete"; total: number }
    | { kind: "bounded-incomplete"; total: number; cap: number; reason: "payout-summary-cap-exceeded" };
}> {
  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM settlement_payout_pages
       WHERE account_id = $1
         AND status IN ('requested', 'in-transit', 'failed')`,
      [accountId],
    ),
    db.query<SettlementPayoutRow>(
      `${payoutSummarySelect}
       WHERE account_id = $1
         AND status IN ('requested', 'in-transit', 'failed')
       ORDER BY settlement_payout_pages.updated_at DESC, payout_id DESC
       LIMIT $2`,
      [accountId, PAYOUT_SUMMARY_HARD_CAP + 1],
    ),
  ]);

  const total = Number(countResult.rows[0]?.count ?? 0);
  const overflow = total > PAYOUT_SUMMARY_HARD_CAP || itemsResult.rows.length > PAYOUT_SUMMARY_HARD_CAP;
  const items = itemsResult.rows.slice(0, PAYOUT_SUMMARY_HARD_CAP);
  return {
    items,
    total,
    completeness: overflow
      ? {
          kind: "bounded-incomplete",
          total,
          cap: PAYOUT_SUMMARY_HARD_CAP,
          reason: "payout-summary-cap-exceeded",
        }
      : { kind: "complete", total },
  };
}

export async function getPayoutByProviderPayoutReference(
  db: PgQueryable,
  providerPayoutReference: string,
): Promise<SettlementPayoutRow | null> {
  const result = await db.query<SettlementPayoutRow>(
    `${payoutSelect}
     WHERE provider_payout_reference = $1`,
    [providerPayoutReference],
  );

  return result.rows[0] ?? null;
}

export async function getPayoutByProviderOperationReference(
  db: PgQueryable,
  providerObjectReference: string,
): Promise<SettlementPayoutRow | null> {
  const result = await db.query<SettlementPayoutRow>(
    `${payoutSelect}
     WHERE payout_id = (
       SELECT payout_id
       FROM settlement_provider_operations
       WHERE provider_object_reference = $1
         AND payout_id IS NOT NULL
       ORDER BY completed_at DESC NULLS LAST, updated_at DESC, operation_key DESC
       LIMIT 1
     )`,
    [providerObjectReference],
  );

  return result.rows[0] ?? null;
}

/** A transfer the payout has on record was not returned to the platform. */
const payoutTransferNotReturned = `(
      (
        provider_transfer_reference IS NOT NULL
        OR EXISTS (
          SELECT 1
          FROM settlement_provider_operations transfer
          WHERE transfer.payout_id = settlement_payout_pages.payout_id
            AND transfer.operation_kind = 'platform-transfer-create'
            AND transfer.provider_object_reference IS NOT NULL
        )
      )
      AND NOT EXISTS (
        SELECT 1
        FROM settlement_provider_operations reversal
        WHERE reversal.payout_id = settlement_payout_pages.payout_id
          AND reversal.operation_kind = 'platform-transfer-reversal'
          AND reversal.status = 'succeeded'
      )
    )`;

/**
 * A failed payout still needs work while the wallet holds its money, or while a transfer it has on record was not
 * returned to the platform.
 */
const unsettledFailedPayout = `(
  status = 'failed'
  AND (
    0 < ${payoutWalletHolding}
    OR ${payoutTransferNotReturned}
  )
)`;

/**
 * Why a failed payout is reviewed when the wallet holds money for it that none of its own debits accounts for. A pass
 * can return nothing more for such a payout, so only a person can settle it.
 */
export const FAILED_PAYOUT_HOLDS_UNMATCHED_WALLET_MONEY =
  "A failed payout still holds wallet money that could not be matched to its debit.";

/**
 * Why a payout that a pass has no credit left to post for is reviewed while a transfer for it was not returned. The
 * seller may have the money twice, so a pass returns nothing by itself and only a person can settle it.
 */
export const CLOSED_PAYOUT_TRANSFER_NOT_RETURNED = "A closed payout still has a transfer that was not returned.";

/** Whether a payout was sent to review for `reason`, one of the fixed texts above. */
const payoutReviewedFor = (reason: string) => `EXISTS (
        SELECT 1
        FROM settlement_provider_operations review
        WHERE review.payout_id = settlement_payout_pages.payout_id
          AND review.operation_kind = 'payout-review-required'
          AND review.request_json->>'reason' = '${reason}'
      )`;

/**
 * The failed payouts a pass still has something to do for. Money already under review for a reason only a person can
 * settle is not one of them: taking the payout again would ask the provider and read the wallet on every pass for
 * nothing.
 */
const failedPayoutAPassCanSettle = `(
  status = 'failed'
  AND (
    (
      0 < ${payoutWalletHolding}
      AND NOT ${payoutReviewedFor(FAILED_PAYOUT_HOLDS_UNMATCHED_WALLET_MONEY)}
    )
    OR (
      ${payoutTransferNotReturned}
      AND NOT ${payoutReviewedFor(CLOSED_PAYOUT_TRANSFER_NOT_RETURNED)}
    )
  )
)`;

/** Payouts that can still move come first in a list. A pass takes its payouts by turn, see below. */
const reconciliationOrder = `ORDER BY
  (settlement_payout_pages.status = 'failed') ASC,
  settlement_payout_pages.updated_at ASC,
  payout_id ASC`;

/**
 * When a reconciliation pass last got to the payout. Null for a payout no pass has got to: a claim with no attempts
 * was taken by a pass that ended, or ran out of time, before this payout.
 */
const lastReachedByAPass = `(
  SELECT taken.updated_at
  FROM settlement_work_claims taken
  WHERE taken.work_kind = 'payout-reconciliation'
    AND taken.entity_id = settlement_payout_pages.payout_id
    AND taken.attempts > 0
)`;

/** How long a pass holds the payouts it takes when its caller does not say. */
export const PAYOUT_RECONCILIATION_CLAIM_TTL_MS = 120_000;

/** How long after the provider reported a payout paid a pass still asks about it, because a bank can return it. */
const PAID_PAYOUT_RECHECK_FOR_MS = 10 * 24 * 60 * 60 * 1000;

/** How often a pass asks about a paid payout during that time. */
const PAID_PAYOUT_RECHECK_EVERY_MS = 24 * 60 * 60 * 1000;

export async function listPayoutsNeedingReconciliation(
  db: PgQueryable,
  params: Readonly<{
    accountId?: string | null;
    limit?: number;
    filter?: string | null;
    claimOwnerId?: string;
    claimTtlMs?: number;
  }> = {},
): Promise<SettlementPayoutRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  const filterSql = (() => {
    switch (params.filter ?? "all") {
      case "missing-provider-reference":
        return "AND provider_payout_reference IS NULL";
      case "in-transit":
        return "AND status = 'in-transit'";
      case "failed":
        return "AND status = 'failed'";
      case "stale-requested":
        return "AND status = 'requested' AND updated_at < NOW() - INTERVAL '15 minutes'";
      default:
        return "";
    }
  })();
  if (params.claimOwnerId) {
    const result = await db.query<SettlementPayoutRow>(
      // A pass takes the payouts no pass has got to for longest, so each one has its turn however many are due. Half
      // of a pass is kept for payouts whose money is neither with the seller nor on its way. The rows alternate
      // between those and the others, longest waiting first, so a pass that runs out of time has served both. A
      // payout keeps its place until a pass gets to it, which renewing its claim records. Payouts another pass holds
      // are left to it. A paid payout is asked about again once a day for a while.
      `WITH candidates AS (
         SELECT
           payout_id,
           row_number() OVER (ORDER BY place ASC, reserved DESC) AS position
         FROM (
           SELECT
             payout_id,
             reserved,
             row_number() OVER (
               PARTITION BY reserved
               ORDER BY reached_at ASC NULLS FIRST, updated_at ASC, payout_id ASC
             ) AS place
           FROM (
             SELECT
               payout_id,
               updated_at,
               reached_at,
               unaccounted AND row_number() OVER (
                 PARTITION BY unaccounted
                 ORDER BY reached_at ASC NULLS FIRST, updated_at ASC, payout_id ASC
               ) <= $5 AS reserved
             FROM (
               SELECT
                 payout_id,
                 updated_at,
                 ${lastReachedByAPass} AS reached_at,
                 status IN ('failed', 'requested') AS unaccounted
               FROM settlement_payout_pages
               WHERE (
                 status = 'in-transit'
                 OR ${failedPayoutAPassCanSettle}
                 OR (
                   status = 'requested'
                   AND updated_at < NOW() - INTERVAL '15 minutes'
                 )
                 OR (
                   status = 'completed'
                   AND provider_payout_reference IS NOT NULL
                   AND completed_at > now() - ($6::text || ' milliseconds')::interval
                   AND COALESCE(${lastReachedByAPass} < now() - ($7::text || ' milliseconds')::interval, true)
                 )
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM settlement_work_claims held
                 WHERE held.work_kind = 'payout-reconciliation'
                   AND held.entity_id = settlement_payout_pages.payout_id
                   AND held.owner_id <> $2
                   AND held.claim_expires_at > now()
               )
               AND ($4::text IS NULL OR account_id = $4)
               ${filterSql}
             ) due
           ) ranked
           ORDER BY reserved DESC, place ASC
           LIMIT $1
         ) taken
       ),
       claimed AS (
         INSERT INTO settlement_work_claims (
           work_kind,
           entity_id,
           owner_id,
           claim_expires_at,
           attempts,
           updated_at
         )
         SELECT
           'payout-reconciliation',
           payout_id,
           $2,
           now() + ($3::text || ' milliseconds')::interval,
           0,
           now()
         FROM candidates
         ON CONFLICT (work_kind, entity_id)
         DO UPDATE SET
           owner_id = EXCLUDED.owner_id,
           claim_expires_at = EXCLUDED.claim_expires_at
         WHERE settlement_work_claims.claim_expires_at <= now()
            OR settlement_work_claims.owner_id = EXCLUDED.owner_id
         RETURNING entity_id
       )
       ${payoutSelect}
       WHERE payout_id IN (SELECT entity_id FROM claimed)
       ORDER BY (
         SELECT candidates.position
         FROM candidates
         WHERE candidates.payout_id = settlement_payout_pages.payout_id
       ) ASC`,
      [
        limit,
        params.claimOwnerId,
        params.claimTtlMs ?? PAYOUT_RECONCILIATION_CLAIM_TTL_MS,
        params.accountId ?? null,
        Math.ceil(limit / 2),
        PAID_PAYOUT_RECHECK_FOR_MS,
        PAID_PAYOUT_RECHECK_EVERY_MS,
      ],
    );

    return result.rows;
  }

  const result = await db.query<SettlementPayoutRow>(
    `${payoutSelect}
     WHERE (
       status = 'in-transit'
       OR ${unsettledFailedPayout}
       OR (
         status = 'requested'
         AND updated_at < NOW() - INTERVAL '15 minutes'
       )
     )
     AND ($2::text IS NULL OR account_id = $2)
     ${filterSql}
     ${reconciliationOrder}
     LIMIT $1`,
    [limit, params.accountId ?? null],
  );

  return result.rows;
}

/**
 * Extends a pass's claim on a payout it has got to, which gives the payout its turn. Answers false when the claim ran
 * out or was taken: the pass then leaves the payout, and the payout keeps its place.
 */
export async function renewPayoutReconciliationWorkClaim(
  db: PgQueryable,
  params: Readonly<{ payoutId: string; claimOwnerId: string; claimTtlMs: number }>,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE settlement_work_claims
     SET claim_expires_at = now() + ($3::text || ' milliseconds')::interval,
         attempts = attempts + 1,
         updated_at = now()
     WHERE work_kind = 'payout-reconciliation'
       AND entity_id = $1
       AND owner_id = $2
       AND claim_expires_at > now()`,
    [params.payoutId, params.claimOwnerId, params.claimTtlMs],
  );

  return Number(result.rowCount ?? 0) > 0;
}

/**
 * Takes a payout's provider attempt for one caller. While it is held, no other caller sends that payout's transfer
 * or provider payout, and a failure recorded for the payout returns no money. Answers whether the caller holds it.
 */
export async function claimPayoutProviderAttempt(
  db: PgQueryable,
  params: Readonly<{ payoutId: string; attemptId: string; ttlMs: number }>,
): Promise<boolean> {
  const result = await db.query(
    `INSERT INTO settlement_work_claims (
       work_kind,
       entity_id,
       owner_id,
       claim_expires_at,
       attempts,
       updated_at
     ) VALUES (
       'payout-provider-attempt',
       $1,
       $2,
       now() + ($3::text || ' milliseconds')::interval,
       1,
       now()
     )
     ON CONFLICT (work_kind, entity_id)
     DO UPDATE SET
       owner_id = EXCLUDED.owner_id,
       claim_expires_at = EXCLUDED.claim_expires_at,
       attempts = settlement_work_claims.attempts + 1,
       updated_at = EXCLUDED.updated_at
     WHERE settlement_work_claims.claim_expires_at <= now()`,
    [params.payoutId, params.attemptId, params.ttlMs],
  );

  return Number(result.rowCount ?? 0) > 0;
}

/** Extends a provider attempt its caller has held without a gap. Answers false once it ran out or was taken. */
export async function renewPayoutProviderAttempt(
  db: PgQueryable,
  params: Readonly<{ payoutId: string; attemptId: string; ttlMs: number }>,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE settlement_work_claims
     SET claim_expires_at = now() + ($3::text || ' milliseconds')::interval,
         updated_at = now()
     WHERE work_kind = 'payout-provider-attempt'
       AND entity_id = $1
       AND owner_id = $2
       AND claim_expires_at > now()`,
    [params.payoutId, params.attemptId, params.ttlMs],
  );

  return Number(result.rowCount ?? 0) > 0;
}

export async function releasePayoutProviderAttempt(
  db: PgQueryable,
  params: Readonly<{ payoutId: string; attemptId: string }>,
): Promise<void> {
  await db.query(
    `UPDATE settlement_work_claims
     SET claim_expires_at = now(),
         updated_at = now()
     WHERE work_kind = 'payout-provider-attempt'
       AND entity_id = $1
       AND owner_id = $2
       AND claim_expires_at > now()`,
    [params.payoutId, params.attemptId],
  );
}

/** Whether a caller other than `attemptId` may be sending something to the provider for the payout right now. */
export async function isPayoutProviderAttemptHeldByAnother(
  db: PgQueryable,
  params: Readonly<{ payoutId: string; attemptId?: string | null }>,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1
     FROM settlement_work_claims
     WHERE work_kind = 'payout-provider-attempt'
       AND entity_id = $1
       AND claim_expires_at > now()
       AND ($2::text IS NULL OR owner_id <> $2)`,
    [params.payoutId, params.attemptId ?? null],
  );

  return result.rows.length > 0;
}

export async function getPayout(
  db: PgQueryable,
  payoutId: string,
  accountId: string,
): Promise<SettlementPayoutRow | null> {
  const result = await db.query<SettlementPayoutRow>(
    `${payoutSelect}
     WHERE payout_id = $1
       AND account_id = $2`,
    [payoutId, accountId],
  );

  return result.rows[0] ?? null;
}

export async function getAccountPayoutRiskSummary(
  db: PgQueryable,
  accountId: string,
): Promise<SettlementPayoutRiskSummaryRow> {
  const result = await db.query<{
    failed_payout_count: string;
    stale_requested_payout_count: string;
    in_transit_payout_count: string;
    recent_failure_pause_ends_at?: string | null;
  }>(
    `SELECT
       COUNT(*) FILTER (
         WHERE status = 'failed'
           AND updated_at > NOW() - ${failedPayoutPause}
       )::text AS failed_payout_count,
       to_char(
         (
           MAX(updated_at) FILTER (
             WHERE status = 'failed'
               AND updated_at > NOW() - ${failedPayoutPause}
           ) + ${failedPayoutPause}
         ) AT TIME ZONE 'UTC',
         'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
       ) AS recent_failure_pause_ends_at,
       COUNT(*) FILTER (
         WHERE status = 'requested'
           AND updated_at < NOW() - INTERVAL '15 minutes'
       )::text AS stale_requested_payout_count,
       COUNT(*) FILTER (
         WHERE status = 'in-transit'
           AND updated_at < NOW() - INTERVAL '7 days'
       )::text AS in_transit_payout_count
     FROM settlement_payout_pages
     WHERE account_id = $1`,
    [accountId],
  );
  const row = result.rows[0];

  return {
    failed_payout_count: Number(row?.failed_payout_count ?? 0),
    stale_requested_payout_count: Number(row?.stale_requested_payout_count ?? 0),
    in_transit_payout_count: Number(row?.in_transit_payout_count ?? 0),
    recent_failure_pause_ends_at: row?.recent_failure_pause_ends_at ?? null,
  };
}

export async function listActivePayoutIdsInUtcMonth(
  db: PgQueryable,
  params: Readonly<{ accountId: string; at: string }>,
): Promise<readonly string[]> {
  const month = payoutUtcMonthWindow(params.at);
  const result = await db.query<{ payout_id: string }>(
    `SELECT requested.payload ->> 'payoutId' AS payout_id
     FROM event_store_events requested
     WHERE requested.event_type = 'settlement.payout.requested'
       AND requested.payload ->> 'accountId' = $1
       AND (requested.payload ->> 'requestedAt')::timestamptz >= $2::timestamptz
       AND (requested.payload ->> 'requestedAt')::timestamptz < $3::timestamptz
       AND requested.payload ->> 'payoutId' IS NOT NULL
       AND NOT EXISTS (
         SELECT 1
         FROM event_store_events failed
         WHERE failed.stream_id = requested.stream_id
           AND failed.event_type = 'settlement.payout.failed'
       )
     ORDER BY payout_id ASC`,
    [params.accountId, month.startsAt, month.endsAt],
  );
  return result.rows.map((row) => row.payout_id);
}

export async function recordSettlementProviderIdempotencyKey(
  db: PgQueryable,
  entry: Readonly<{
    operationKey: string;
    providerName: string;
    operationKind: string;
    accountId?: string | null;
    payoutId?: string | null;
    providerObjectReference?: string | null;
    idempotencyKey: string;
    createdAt?: string;
  }>,
) {
  await db.query(
    `INSERT INTO settlement_provider_idempotency_keys (
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payout_id,
       provider_object_reference,
       idempotency_key,
       created_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (operation_key) DO UPDATE
     SET provider_name = EXCLUDED.provider_name,
         operation_kind = EXCLUDED.operation_kind,
         account_id = EXCLUDED.account_id,
         payout_id = EXCLUDED.payout_id,
         provider_object_reference = EXCLUDED.provider_object_reference,
         idempotency_key = EXCLUDED.idempotency_key`,
    [
      entry.operationKey,
      entry.providerName,
      entry.operationKind,
      entry.accountId ?? null,
      entry.payoutId ?? null,
      entry.providerObjectReference ?? null,
      entry.idempotencyKey,
      entry.createdAt ?? new Date().toISOString(),
    ],
  );
}

export type PayoutRequestIdempotencyRecord = Readonly<{
  payout_id: string;
  requested_amount: string;
  currency_code: string;
}>;

/** Look up an existing payout-request idempotency reservation for this account and key. */
export async function findPayoutRequestIdempotency(
  db: PgQueryable,
  accountId: string,
  idempotencyKey: string,
): Promise<PayoutRequestIdempotencyRecord | null> {
  const result = await db.query<PayoutRequestIdempotencyRecord>(
    `SELECT payout_id, requested_amount::text AS requested_amount, currency_code
     FROM settlement_payout_request_idempotency
     WHERE account_id = $1 AND idempotency_key = $2`,
    [accountId, idempotencyKey],
  );
  return result.rows[0] ?? null;
}

/**
 * Reserve (account_id, idempotency_key) for a freshly minted payout. Returns the
 * winning reservation: `reserved` is true when this call inserted the row, false
 * when a concurrent request already owned the key (in which case the returned
 * payout_id is the winner's, and this caller must replay it rather than proceed).
 * The no-op conflict update leaves the winning values intact while making the
 * committed winner returnable after PostgreSQL waits for its transaction.
 * `xmax` distinguishes the inserted tuple from the conflict-update tuple.
 */
export async function reservePayoutRequestIdempotency(
  db: PgQueryable,
  entry: Readonly<{
    accountId: string;
    idempotencyKey: string;
    payoutId: string;
    requestedAmount: string;
    currencyCode: string;
    createdAt: string;
  }>,
): Promise<PayoutRequestIdempotencyRecord & Readonly<{ reserved: boolean }>> {
  const result = await db.query<PayoutRequestIdempotencyRecord & { reserved: boolean }>(
    `INSERT INTO settlement_payout_request_idempotency AS reservation (
       account_id, idempotency_key, payout_id, requested_amount, currency_code, created_at
     ) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (account_id, idempotency_key) DO UPDATE
       SET idempotency_key = reservation.idempotency_key
     RETURNING payout_id,
               requested_amount::text AS requested_amount,
               currency_code,
               (xmax = 0) AS reserved`,
    [entry.accountId, entry.idempotencyKey, entry.payoutId, entry.requestedAmount, entry.currencyCode, entry.createdAt],
  );
  const row = result.rows[0];
  if (!row) {
    throw new Error("Payout request idempotency reservation returned no row.");
  }
  return row;
}

/**
 * Release only the reservation this request inserted, and only while its payout
 * stream is provably absent. Post-append ambiguity therefore keeps the key.
 */
export async function releaseUncommittedPayoutRequestIdempotency(
  db: PgQueryable,
  entry: Readonly<{ accountId: string; idempotencyKey: string; payoutId: string }>,
): Promise<boolean> {
  const result = await db.query<{ payout_id: string }>(
    `DELETE FROM settlement_payout_request_idempotency reservation
     WHERE reservation.account_id = $1
       AND reservation.idempotency_key = $2
       AND reservation.payout_id = $3
       AND NOT EXISTS (
         SELECT 1
         FROM event_store_events appended
         WHERE appended.stream_id = $4
       )
     RETURNING reservation.payout_id`,
    [entry.accountId, entry.idempotencyKey, entry.payoutId, `settlement.payout-${entry.payoutId}`],
  );
  return result.rows[0]?.payout_id === entry.payoutId;
}

export async function recordSettlementProviderOperationPending(
  db: PgQueryable,
  operation: Readonly<{
    operationKey: string;
    providerName: string;
    operationKind: string;
    accountId?: string | null;
    payoutId?: string | null;
    idempotencyKey: string;
    request?: unknown;
    createdAt?: string;
  }>,
) {
  const timestamp = operation.createdAt ?? new Date().toISOString();
  await db.query(
    `INSERT INTO settlement_provider_operations (
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payout_id,
       idempotency_key,
       request_json,
       status,
       created_at,
       updated_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, 'pending', $8, $8)
     ON CONFLICT (operation_key) DO UPDATE
     SET provider_name = EXCLUDED.provider_name,
         operation_kind = EXCLUDED.operation_kind,
         account_id = EXCLUDED.account_id,
         payout_id = EXCLUDED.payout_id,
         idempotency_key = EXCLUDED.idempotency_key,
         request_json = CASE
           WHEN COALESCE(settlement_provider_operations.request_json->>'providerReference', '') <> ''
             THEN settlement_provider_operations.request_json
           ELSE EXCLUDED.request_json
         END,
         updated_at = EXCLUDED.updated_at`,
    [
      operation.operationKey,
      operation.providerName,
      operation.operationKind,
      operation.accountId ?? null,
      operation.payoutId ?? null,
      operation.idempotencyKey,
      JSON.stringify(operation.request ?? {}),
      timestamp,
    ],
  );
}

export async function recordSettlementProviderOperationSucceeded(
  db: PgQueryable,
  operation: Readonly<{
    operationKey: string;
    providerObjectReference: string | null;
    completedAt?: string;
  }>,
) {
  const timestamp = operation.completedAt ?? new Date().toISOString();
  await db.query(
    `UPDATE settlement_provider_operations
     SET status = 'succeeded',
         provider_object_reference = $2,
         error_message = NULL,
         completed_at = $3,
         updated_at = $3
     WHERE operation_key = $1`,
    [operation.operationKey, operation.providerObjectReference, timestamp],
  );
}

/** Opens a finished operation again, so it is listed as open work once more. */
export async function reopenSettlementProviderOperation(
  db: PgQueryable,
  operation: Readonly<{ operationKey: string; reopenedAt?: string }>,
) {
  await db.query(
    `UPDATE settlement_provider_operations
     SET status = 'pending',
         provider_object_reference = NULL,
         completed_at = NULL,
         updated_at = $2
     WHERE operation_key = $1
       AND status = 'succeeded'`,
    [operation.operationKey, operation.reopenedAt ?? new Date().toISOString()],
  );
}

export async function recordSettlementProviderOperationFailed(
  db: PgQueryable,
  operation: Readonly<{
    operationKey: string;
    errorMessage: string;
    completedAt?: string;
  }>,
) {
  const timestamp = operation.completedAt ?? new Date().toISOString();
  await db.query(
    `UPDATE settlement_provider_operations
     SET status = 'failed',
         error_message = $2,
         completed_at = $3,
         updated_at = $3
     WHERE operation_key = $1
       AND status = 'pending'`,
    [operation.operationKey, operation.errorMessage, timestamp],
  );
}

export async function listSettlementProviderOperationsForPayout(
  db: PgQueryable,
  payoutId: string,
): Promise<SettlementProviderOperationRow[]> {
  const result = await db.query<SettlementProviderOperationRow>(
    `SELECT
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payout_id,
       idempotency_key,
       request_json,
       status,
       provider_object_reference,
       error_message,
       created_at,
       updated_at,
       completed_at
     FROM settlement_provider_operations
     WHERE payout_id = $1
     ORDER BY created_at ASC, operation_key ASC`,
    [payoutId],
  );

  return result.rows;
}

export async function listSettlementProviderIdempotencyKeys(
  db: PgQueryable,
  params: Readonly<{ accountId: string | null; limit?: number }>,
): Promise<SettlementProviderIdempotencyKeyRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 25, 100));
  const result = await db.query<SettlementProviderIdempotencyKeyRow>(
    `SELECT
       operation_key,
       provider_name,
       operation_kind,
       account_id,
       payout_id,
       provider_object_reference,
       idempotency_key,
       created_at
     FROM settlement_provider_idempotency_keys
     WHERE ($1::text IS NULL OR account_id = $1)
     ORDER BY created_at DESC, operation_key DESC
     LIMIT $2`,
    [params.accountId, limit],
  );

  return result.rows;
}

export async function recordSettlementReconciliationRun(
  db: PgQueryable,
  run: Readonly<{
    reconciliationRunId: string;
    kind: string;
    checked: number;
    reconciled: number;
    ignored: number;
    skipped: number;
    errorCount: number;
    status: string;
    summary?: unknown;
    startedAt: string;
    completedAt: string;
  }>,
) {
  await db.query(
    `INSERT INTO settlement_reconciliation_runs (
       reconciliation_run_id,
       kind,
       checked_count,
       reconciled_count,
       ignored_count,
       skipped_count,
       error_count,
       status,
       summary,
       started_at,
       completed_at
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11)
     ON CONFLICT (reconciliation_run_id) DO NOTHING`,
    [
      run.reconciliationRunId,
      run.kind,
      run.checked,
      run.reconciled,
      run.ignored,
      run.skipped,
      run.errorCount,
      run.status,
      JSON.stringify(run.summary ?? {}),
      run.startedAt,
      run.completedAt,
    ],
  );
}

export async function listSettlementReconciliationRuns(
  db: PgQueryable,
  params: Readonly<{ limit?: number }> = {},
): Promise<SettlementReconciliationRunRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 25, 100));
  const result = await db.query<SettlementReconciliationRunRow>(
    `SELECT
       reconciliation_run_id,
       kind,
       checked_count,
       reconciled_count,
       ignored_count,
       skipped_count,
       error_count,
       status,
       summary,
       started_at,
       completed_at
     FROM settlement_reconciliation_runs
     ORDER BY completed_at DESC, reconciliation_run_id DESC
     LIMIT $1`,
    [limit],
  );

  return result.rows;
}
