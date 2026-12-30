import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { normalizeSignedMoneyAmount } from "@chase-sets/primitives/money";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createEmptyWalletSummary, type LedgerEntryDirection } from "../../../support/runtime-support/common";
import type { WalletAdjustmentReasonCode } from "../domain/wallet-adjustment";

export type SettlementWalletRow = Readonly<{
  account_id: string;
  currency_code: string;
  pending_balance_amount: string;
  available_balance_amount: string;
  /**
   * Money the account added by card and has not spent, had refunded or lost to a dispute. It can pay
   * for purchases and labels. It is never earnings: it is not in `available_balance_amount`, is
   * never pending and is never paid out to a bank. Every wallet read returns it; it is optional
   * here only so rows built before it existed still type-check, and absent means "0.00".
   */
  prepaid_balance_amount?: string;
  total_credited_amount: string;
  total_debited_amount: string;
  negative_balance_status: "in-good-standing" | "negative" | "collections";
  negative_balance_started_at: string | null;
  collections_escalated_at: string | null;
  opened_at: string | null;
  updated_at: string | null;
}>;

export type SettlementLedgerEntryRow = Readonly<{
  ledger_entry_id: string;
  account_id: string;
  kind: string;
  direction: LedgerEntryDirection;
  amount: string;
  currency_code: string;
  /** `pending`, `available`, or `prepaid` for an entry that moved only Prepaid Balance. */
  funds_status: string;
  order_id: string | null;
  payment_id: string | null;
  payout_id: string | null;
  description: string | null;
  posted_at: string;
  available_at: string | null;
  updated_at: string;
  /** The part of `amount` that moved Prepaid Balance. The rest moved the balance `funds_status` names. Only `listWalletEntries` reads it. */
  prepaid_amount?: string;
  /**
   * Wallet Adjustment linkage (ADR 0020), present only when `kind` is
   * `"adjustment"` -- `null` for every other ledger entry kind. Joined in
   * from `settlement_wallet_adjustment_pages` so the account-facing ledger
   * can present a Wallet Adjustment detail link and reversal status without
   * exposing the raw `description` free text, which may carry an operator's
   * internal explanation. `listWalletEntries` is the only query that
   * populates these; every other reader of `SettlementLedgerEntryRow` leaves
   * them `undefined` at the type level via the optional modifier below.
   */
  adjustment_id?: string | null;
  adjustment_display_reference?: string | null;
  adjustment_status?: "requested" | "approved" | "rejected" | "posted" | "reversed" | null;
  adjustment_reason_code?: WalletAdjustmentReasonCode | null;
  adjustment_reversal_of_adjustment_id?: string | null;
  adjustment_reversed_by_adjustment_id?: string | null;
}>;

/**
 * A ledger entry as its account reads it. An adjustment's description carries the operator's explanation and a returned
 * payout's carries the provider's words, so neither is shown; the kind and the linked fields say what the entry is.
 */
export function accountLedgerEntry(entry: SettlementLedgerEntryRow): SettlementLedgerEntryRow {
  const returnedPayout = entry.payout_id != null && entry.direction === "credit";
  return entry.kind === "adjustment" || returnedPayout ? { ...entry, description: null } : entry;
}

const walletSelect = `
  SELECT
    account_id,
    currency_code,
    pending_balance_amount::text AS pending_balance_amount,
    available_balance_amount::text AS available_balance_amount,
    prepaid_balance_amount::text AS prepaid_balance_amount,
    total_credited_amount::text AS total_credited_amount,
    total_debited_amount::text AS total_debited_amount,
    negative_balance_status,
    negative_balance_started_at,
    collections_escalated_at,
    opened_at,
    updated_at
  FROM settlement_wallet_pages
`;

function normalizeWalletRow(row: SettlementWalletRow): SettlementWalletRow {
  return {
    ...row,
    prepaid_balance_amount: row.prepaid_balance_amount ?? "0.00",
    negative_balance_status: row.negative_balance_status ?? "in-good-standing",
    negative_balance_started_at: row.negative_balance_started_at ?? null,
    collections_escalated_at: row.collections_escalated_at ?? null,
  };
}

export async function getWallet(db: PgQueryable, accountId: string): Promise<SettlementWalletRow> {
  const result = await db.query<SettlementWalletRow>(
    `${walletSelect}
     WHERE account_id = $1`,
    [accountId],
  );

  const row = result.rows[0];
  if (row) {
    return normalizeWalletRow(row);
  }

  const empty = createEmptyWalletSummary(accountId as AccountId);
  return {
    account_id: empty.accountId,
    currency_code: empty.currencyCode,
    pending_balance_amount: empty.pendingBalanceAmount,
    available_balance_amount: empty.availableBalanceAmount,
    prepaid_balance_amount: "0.00",
    total_credited_amount: empty.totalCreditedAmount,
    total_debited_amount: empty.totalDebitedAmount,
    negative_balance_status: "in-good-standing",
    negative_balance_started_at: null,
    collections_escalated_at: null,
    opened_at: empty.openedAt,
    updated_at: empty.updatedAt,
  };
}

export async function listNegativeBalanceAccounts(
  db: PgQueryable,
  params: Readonly<{ limit?: number; offset?: number }> = {},
): Promise<{ items: SettlementWalletRow[]; total: number }> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  const offset = Math.max(0, params.offset ?? 0);

  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM settlement_wallet_pages
       WHERE negative_balance_status <> 'in-good-standing'`,
    ),
    db.query<SettlementWalletRow>(
      `${walletSelect}
       WHERE negative_balance_status <> 'in-good-standing'
       ORDER BY negative_balance_started_at ASC NULLS LAST, account_id ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset],
    ),
  ]);

  return {
    items: itemsResult.rows.map(normalizeWalletRow),
    total: Number(countResult.rows[0]?.count ?? 0),
  };
}

export async function listNegativeBalanceCollectionsCandidates(
  db: PgQueryable,
  params: Readonly<{
    now: string;
    thresholdAmount: string;
    gracePeriodDays: number;
    limit?: number;
  }>,
): Promise<SettlementWalletRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 250, 1000));
  const result = await db.query<SettlementWalletRow>(
    `${walletSelect}
     WHERE negative_balance_status = 'negative'
       AND available_balance_amount <= -($2::numeric)
       AND negative_balance_started_at <= ($1::timestamptz - ($3::text || ' days')::interval)
     ORDER BY negative_balance_started_at ASC, account_id ASC
     LIMIT $4`,
    [params.now, params.thresholdAmount, params.gracePeriodDays, limit],
  );

  return result.rows.map(normalizeWalletRow);
}

export async function listWalletEntries(
  db: PgQueryable,
  params: Readonly<{ accountId: string; limit?: number; offset?: number }>,
): Promise<{ items: SettlementLedgerEntryRow[]; total: number }> {
  const limit = Math.max(1, Math.min(params.limit ?? 50, 250));
  const offset = Math.max(0, params.offset ?? 0);

  const [countResult, itemsResult] = await Promise.all([
    db.query<{ count: string }>(
      `SELECT COUNT(*) AS count
       FROM settlement_ledger_entry_pages
       WHERE account_id = $1`,
      [params.accountId],
    ),
    db.query<SettlementLedgerEntryRow>(
      `SELECT
         entry.ledger_entry_id,
         entry.account_id,
         entry.kind,
         entry.direction,
         entry.amount::text AS amount,
         entry.currency_code,
         entry.funds_status,
         entry.order_id,
         entry.payment_id,
         entry.payout_id,
         entry.description,
         entry.posted_at,
         entry.available_at,
         entry.updated_at,
         entry.prepaid_amount::text AS prepaid_amount,
         adjustment.adjustment_id AS adjustment_id,
         adjustment.display_reference AS adjustment_display_reference,
         adjustment.status AS adjustment_status,
         adjustment.reason_code AS adjustment_reason_code,
         adjustment.reversal_of_adjustment_id AS adjustment_reversal_of_adjustment_id,
         adjustment.reversed_by_adjustment_id AS adjustment_reversed_by_adjustment_id
       FROM settlement_ledger_entry_pages entry
       LEFT JOIN settlement_wallet_adjustment_pages adjustment
         ON adjustment.posted_ledger_entry_id = entry.ledger_entry_id
       WHERE entry.account_id = $1
       ORDER BY entry.posted_at DESC, entry.ledger_entry_id DESC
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
 * The pending sale proceeds and shipping allowances whose funds are due: those
 * whose clearance window has passed with no active hold, and those of an order
 * refunded in full at the seller's cost. The refund already debited the
 * seller's available balance, so nothing is left to hold, and until its own
 * credits clear the seller's other sales pay for it. A refund the platform
 * paid for posts no seller debit and so clears nothing early.
 */
export async function listPendingCreditEntriesMaturedBy(
  db: PgQueryable,
  params: Readonly<{
    now: string;
    /** Settlement clearance policy's base clearance days (see `../domain/clearance-policy.ts`) -- resolved by the caller, not defaulted here. */
    baseClearanceDays: number;
    /** Settlement clearance policy's extended clearance days. */
    extendedClearanceDays: number;
    /** Settlement clearance policy's high-value threshold amount (decimal string). */
    highValueThresholdAmount: string;
    limit?: number;
    claimOwnerId?: string;
    claimTtlMs?: number;
  }>,
): Promise<SettlementLedgerEntryRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 250, 1000));
  if (params.claimOwnerId) {
    const result = await db.query<SettlementLedgerEntryRow>(
      `WITH candidates AS (
         SELECT ledger_entry_id
         FROM settlement_ledger_entry_pages
       WHERE ledger_entry_id IN (
         SELECT ledger_entry_id
         FROM settlement_ledger_entry_pages
         WHERE direction = 'credit'
         AND funds_status = 'pending'
         AND kind IN ('sale', 'rebate')
         AND posted_at <= ($1::timestamptz - ($2::text || ' days')::interval)
         AND EXISTS (
           SELECT 1
           FROM settlement_order_fulfillment_sources fulfillment
           WHERE fulfillment.order_id = settlement_ledger_entry_pages.order_id
             AND fulfillment.seller_account_id = settlement_ledger_entry_pages.account_id
             AND fulfillment.status = 'delivered'
             AND fulfillment.delivered_at IS NOT NULL
             AND fulfillment.delivered_at <= (
               $1::timestamptz - CASE
                 WHEN COALESCE((
                   SELECT risk.payout_review_hold OR COALESCE((
                     SELECT current_version FROM event_store_streams
                     WHERE stream_id = 'settlement.payout-review-hold-' || settlement_ledger_entry_pages.account_id
                   ), 0) > risk.payout_review_hold_stream_version
                   FROM settlement_account_risk_sources risk
                   WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                 ), FALSE)
                   OR NOT COALESCE((
                     SELECT risk.trusted_seller
                     FROM settlement_account_risk_sources risk
                     WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                   ), FALSE)
                   OR COALESCE((
                     SELECT risk.review_count
                     FROM settlement_account_risk_sources risk
                     WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                   ), 0) = 0
                   OR COALESCE((
                     SELECT risk.shared_instrument_cluster_count
                     FROM settlement_account_risk_sources risk
                     WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                   ), 0) > 0
                   OR COALESCE((
                     SELECT risk.shared_address_cluster_count
                     FROM settlement_account_risk_sources risk
                     WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                   ), 0) > 0
                   OR NOT EXISTS (
                     SELECT 1
                     FROM settlement_order_trust_signal_sources trust_source
                     WHERE trust_source.order_id = settlement_ledger_entry_pages.order_id
                       AND trust_source.seller_account_id = settlement_ledger_entry_pages.account_id
                       AND trust_source.trust_signal_eligible = TRUE
                   )
                   OR EXISTS (
                     SELECT 1
                     FROM settlement_ledger_entry_pages order_sale
                     WHERE order_sale.order_id = settlement_ledger_entry_pages.order_id
                       AND order_sale.account_id = settlement_ledger_entry_pages.account_id
                       AND order_sale.direction = 'credit'
                       AND order_sale.kind = 'sale'
                       AND order_sale.amount >= $4::numeric
                   )
                 THEN ($3::text || ' days')::interval
                 ELSE ($2::text || ' days')::interval
               END
             )
         )
         AND NOT EXISTS (
           SELECT 1
           FROM settlement_support_holds support_hold
           WHERE support_hold.order_id = settlement_ledger_entry_pages.order_id
             AND support_hold.seller_account_id = settlement_ledger_entry_pages.account_id
             AND support_hold.active = TRUE
             AND NOT EXISTS (
               SELECT 1
               FROM settlement_support_hold_releases hold_release
               WHERE hold_release.support_request_id = support_hold.support_request_id
             )
             AND NOT EXISTS (
               SELECT 1
               FROM settlement_support_hold_operator_releases operator_release
               WHERE operator_release.support_request_id = support_hold.support_request_id
                 AND operator_release.hold_stream_version = support_hold.last_stream_version
             )
         )
         UNION
         SELECT ledger_entry_id
         FROM settlement_ledger_entry_pages
         WHERE direction = 'credit'
         AND funds_status = 'pending'
         AND kind IN ('sale', 'rebate')
         AND (account_id, order_id, payment_id, currency_code) IN (
           SELECT entry.account_id, entry.order_id, entry.payment_id, entry.currency_code
           FROM settlement_ledger_entry_pages entry
           WHERE entry.order_id IN (
             SELECT refund.order_id
             FROM settlement_ledger_entry_pages refund
             WHERE refund.direction = 'debit' AND refund.kind = 'refund'
           )
           GROUP BY entry.account_id, entry.order_id, entry.payment_id, entry.currency_code
           HAVING SUM(entry.amount) FILTER (WHERE entry.direction = 'debit' AND entry.kind = 'refund')
             >= SUM(entry.amount) FILTER (WHERE entry.direction = 'credit' AND entry.kind IN ('sale', 'rebate'))
         )
       )
         ORDER BY posted_at ASC, ledger_entry_id ASC
         LIMIT $5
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
           'seller-funds-release',
           ledger_entry_id,
           $6,
           now() + ($7::text || ' milliseconds')::interval,
           1,
           now()
         FROM candidates
         ON CONFLICT (work_kind, entity_id)
         DO UPDATE SET
           owner_id = EXCLUDED.owner_id,
           claim_expires_at = EXCLUDED.claim_expires_at,
           attempts = settlement_work_claims.attempts + 1,
           updated_at = EXCLUDED.updated_at
         WHERE settlement_work_claims.claim_expires_at <= now()
            OR settlement_work_claims.owner_id = EXCLUDED.owner_id
         RETURNING entity_id
       )
       SELECT
         ledger_entry_id,
         account_id,
         kind,
         direction,
         amount::text AS amount,
         currency_code,
         funds_status,
         order_id,
         payment_id,
         payout_id,
         description,
         posted_at,
         available_at,
         updated_at
       FROM settlement_ledger_entry_pages
       WHERE ledger_entry_id IN (SELECT entity_id FROM claimed)
       ORDER BY posted_at ASC, ledger_entry_id ASC`,
      [
        params.now,
        params.baseClearanceDays,
        params.extendedClearanceDays,
        params.highValueThresholdAmount,
        limit,
        params.claimOwnerId,
        params.claimTtlMs ?? 120_000,
      ],
    );

    return result.rows;
  }

  const result = await db.query<SettlementLedgerEntryRow>(
    `SELECT
       ledger_entry_id,
       account_id,
       kind,
       direction,
       amount::text AS amount,
       currency_code,
       funds_status,
       order_id,
       payment_id,
       payout_id,
       description,
       posted_at,
       available_at,
       updated_at
     FROM settlement_ledger_entry_pages
     WHERE ledger_entry_id IN (
       SELECT ledger_entry_id
       FROM settlement_ledger_entry_pages
       WHERE direction = 'credit'
       AND funds_status = 'pending'
       AND kind IN ('sale', 'rebate')
       AND posted_at <= ($1::timestamptz - ($2::text || ' days')::interval)
       AND EXISTS (
         SELECT 1
         FROM settlement_order_fulfillment_sources fulfillment
         WHERE fulfillment.order_id = settlement_ledger_entry_pages.order_id
           AND fulfillment.seller_account_id = settlement_ledger_entry_pages.account_id
           AND fulfillment.status = 'delivered'
           AND fulfillment.delivered_at IS NOT NULL
           AND fulfillment.delivered_at <= (
             $1::timestamptz - CASE
               WHEN COALESCE((
                 SELECT risk.payout_review_hold OR COALESCE((
                   SELECT current_version FROM event_store_streams
                   WHERE stream_id = 'settlement.payout-review-hold-' || settlement_ledger_entry_pages.account_id
                 ), 0) > risk.payout_review_hold_stream_version
                 FROM settlement_account_risk_sources risk
                 WHERE risk.account_id = settlement_ledger_entry_pages.account_id
               ), FALSE)
                 OR NOT COALESCE((
                   SELECT risk.trusted_seller
                   FROM settlement_account_risk_sources risk
                   WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                 ), FALSE)
                 OR COALESCE((
                   SELECT risk.review_count
                   FROM settlement_account_risk_sources risk
                   WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                 ), 0) = 0
                 OR COALESCE((
                   SELECT risk.shared_instrument_cluster_count
                   FROM settlement_account_risk_sources risk
                   WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                 ), 0) > 0
                 OR COALESCE((
                   SELECT risk.shared_address_cluster_count
                   FROM settlement_account_risk_sources risk
                   WHERE risk.account_id = settlement_ledger_entry_pages.account_id
                 ), 0) > 0
                 OR NOT EXISTS (
                   SELECT 1
                   FROM settlement_order_trust_signal_sources trust_source
                   WHERE trust_source.order_id = settlement_ledger_entry_pages.order_id
                     AND trust_source.seller_account_id = settlement_ledger_entry_pages.account_id
                     AND trust_source.trust_signal_eligible = TRUE
                 )
                 OR EXISTS (
                   SELECT 1
                   FROM settlement_ledger_entry_pages order_sale
                   WHERE order_sale.order_id = settlement_ledger_entry_pages.order_id
                     AND order_sale.account_id = settlement_ledger_entry_pages.account_id
                     AND order_sale.direction = 'credit'
                     AND order_sale.kind = 'sale'
                     AND order_sale.amount >= $4::numeric
                 )
               THEN ($3::text || ' days')::interval
               ELSE ($2::text || ' days')::interval
             END
           )
       )
       AND NOT EXISTS (
         SELECT 1
         FROM settlement_support_holds support_hold
         WHERE support_hold.order_id = settlement_ledger_entry_pages.order_id
           AND support_hold.seller_account_id = settlement_ledger_entry_pages.account_id
           AND support_hold.active = TRUE
           AND NOT EXISTS (
             SELECT 1
             FROM settlement_support_hold_releases hold_release
             WHERE hold_release.support_request_id = support_hold.support_request_id
           )
           AND NOT EXISTS (
             SELECT 1
             FROM settlement_support_hold_operator_releases operator_release
             WHERE operator_release.support_request_id = support_hold.support_request_id
               AND operator_release.hold_stream_version = support_hold.last_stream_version
           )
       )
       UNION
       SELECT ledger_entry_id
       FROM settlement_ledger_entry_pages
       WHERE direction = 'credit'
       AND funds_status = 'pending'
       AND kind IN ('sale', 'rebate')
       AND (account_id, order_id, payment_id, currency_code) IN (
         SELECT entry.account_id, entry.order_id, entry.payment_id, entry.currency_code
         FROM settlement_ledger_entry_pages entry
         WHERE entry.order_id IN (
           SELECT refund.order_id
           FROM settlement_ledger_entry_pages refund
           WHERE refund.direction = 'debit' AND refund.kind = 'refund'
         )
         GROUP BY entry.account_id, entry.order_id, entry.payment_id, entry.currency_code
         HAVING SUM(entry.amount) FILTER (WHERE entry.direction = 'debit' AND entry.kind = 'refund')
           >= SUM(entry.amount) FILTER (WHERE entry.direction = 'credit' AND entry.kind IN ('sale', 'rebate'))
       )
     )
     ORDER BY posted_at ASC, ledger_entry_id ASC
     LIMIT $5`,
    [params.now, params.baseClearanceDays, params.extendedClearanceDays, params.highValueThresholdAmount, limit],
  );

  return result.rows;
}

/**
 * What the account's active spend holds (reservations placed at checkout or for a label, not yet
 * captured or released) reserve from available balance. Subtracted from available balance wherever
 * spendable or payable funds are computed, so a hold cannot be spent or paid out twice. The part of
 * a hold reserved from Prepaid Balance is left out: it was never in available balance, so it must
 * not lower what can be paid out.
 */
export async function getAccountActiveSpendHoldAmount(db: PgQueryable, accountId: string): Promise<string> {
  const result = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount - prepaid_amount), 0)::text AS amount
     FROM settlement_wallet_spend_holds
     WHERE account_id = $1
       AND status = 'active'`,
    [accountId],
  );

  return normalizeSignedMoneyAmount(result.rows[0]?.amount ?? "0");
}

/** Everything the account's active spend holds reserve, from Prepaid Balance and available balance together. */
export async function getAccountActiveSpendHoldTotalAmount(db: PgQueryable, accountId: string): Promise<string> {
  const result = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(amount), 0)::text AS amount
     FROM settlement_wallet_spend_holds
     WHERE account_id = $1
       AND status = 'active'`,
    [accountId],
  );

  return normalizeSignedMoneyAmount(result.rows[0]?.amount ?? "0");
}

export type SettlementSpendHoldRow = Readonly<{
  hold_id: string;
  account_id: string;
  payment_id: string | null;
  amount: string;
  currency_code: string;
  placed_at: string;
  expires_at: string | null;
}>;

/** How long past its time limit a hold is kept while its payment still waits for confirmation. */
const WAITING_PAYMENT_HOLD_EXTENSION_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Active spend holds whose expiry has elapsed by `now` -- the stale-hold sweep's
 * work list, so a reservation cannot leak and permanently withhold balance.
 *
 * A hold whose payment is still waiting for confirmation gets 14 more days: a slow payment method can
 * confirm after the hold's time limit, and the balance has to be there when it does. Its capture or
 * failure ends the hold sooner. The extra time has an end because a payment can be left open with
 * nothing to close it, for example when a seller cancels the unpaid sale. The time limit alone still
 * applies to a hold with no payment on record and to a hold whose payment has ended.
 */
export async function listExpiredActiveSpendHolds(
  db: PgQueryable,
  params: Readonly<{ now: string; limit?: number }>,
): Promise<SettlementSpendHoldRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 250, 1000));
  const result = await db.query<SettlementSpendHoldRow>(
    `SELECT
       hold_id,
       account_id,
       payment_id,
       amount::text AS amount,
       currency_code,
       placed_at,
       expires_at
     FROM settlement_wallet_spend_holds hold
     WHERE hold.status = 'active'
       AND hold.expires_at IS NOT NULL
       AND hold.expires_at <= $1::timestamptz
       AND (
         hold.expires_at <= $3::timestamptz
         OR NOT EXISTS (
           SELECT 1
           FROM settlement_payment_sources payment
           WHERE payment.payment_id = hold.payment_id
             AND payment.status = 'pending-confirmation'
         )
       )
     ORDER BY hold.expires_at ASC, hold.hold_id ASC
     LIMIT $2`,
    [params.now, limit, new Date(Date.parse(params.now) - WAITING_PAYMENT_HOLD_EXTENSION_MS).toISOString()],
  );

  return result.rows;
}

export type SettlementBalanceCreditShortfallRow = Readonly<{
  payment_id: string;
  account_id: string;
  applied_amount: string;
  currency_code: string;
  captured_at: string;
  available_balance_amount: string;
  negative_balance_started_at: string | null;
  hold_release_reason: string | null;
  hold_released_at: string | null;
}>;

/**
 * Captured payments whose applied wallet balance was no longer all there: the buyer's wallet is
 * below zero now, and the payment's capture debit was posted at or after the moment it went below
 * zero, or after the payment's hold had lapsed. The list is for an operator to follow up; a row
 * leaves it when the wallet is back at zero or above.
 */
export async function listBalanceCreditShortfalls(
  db: PgQueryable,
  params: Readonly<{ limit?: number }> = {},
): Promise<SettlementBalanceCreditShortfallRow[]> {
  const limit = Math.max(1, Math.min(params.limit ?? 100, 500));
  const result = await db.query<SettlementBalanceCreditShortfallRow>(
    `SELECT
       entry.payment_id,
       entry.account_id,
       entry.amount::text AS applied_amount,
       entry.currency_code,
       entry.posted_at AS captured_at,
       wallet.available_balance_amount::text AS available_balance_amount,
       wallet.negative_balance_started_at,
       hold.release_reason AS hold_release_reason,
       hold.released_at AS hold_released_at
     FROM settlement_wallet_pages wallet
     JOIN settlement_ledger_entry_pages entry ON entry.account_id = wallet.account_id
     LEFT JOIN settlement_wallet_spend_holds hold ON hold.hold_id = 'hold_balance_credit_' || entry.payment_id
     WHERE wallet.negative_balance_status <> 'in-good-standing'
       AND entry.kind = 'platform-purchase'
       AND entry.direction = 'debit'
       AND entry.payment_id IS NOT NULL
       AND entry.ledger_entry_id = 'led_balance_credit_' || entry.payment_id
       AND (entry.posted_at >= wallet.negative_balance_started_at OR hold.release_reason = 'expired')
     ORDER BY entry.posted_at DESC, entry.payment_id DESC
     LIMIT $1`,
    [limit],
  );

  return result.rows;
}

/** What active holds withhold of the available balance: each held order's credits less its refund debits. */
export async function getAccountActiveSupportHoldAmount(db: PgQueryable, accountId: string): Promise<string> {
  const result = await db.query<{ amount: string }>(
    `SELECT COALESCE(SUM(held.amount), 0)::text AS amount
     FROM (
       SELECT GREATEST(SUM(CASE entry.direction WHEN 'credit' THEN entry.amount ELSE -entry.amount END), 0) AS amount
       FROM settlement_ledger_entry_pages entry
       WHERE entry.account_id = $1
         AND entry.funds_status = 'available'
         AND (entry.direction = 'credit' AND entry.kind IN ('sale', 'rebate')
           OR entry.direction = 'debit' AND entry.kind = 'refund')
         AND EXISTS (
           SELECT 1
           FROM settlement_support_holds support_hold
           WHERE support_hold.order_id = entry.order_id
             AND support_hold.seller_account_id = entry.account_id
             AND support_hold.active = TRUE
             AND NOT EXISTS (
               SELECT 1
               FROM settlement_support_hold_releases hold_release
               WHERE hold_release.support_request_id = support_hold.support_request_id
             )
             AND NOT EXISTS (
               SELECT 1
               FROM settlement_support_hold_operator_releases operator_release
               WHERE operator_release.support_request_id = support_hold.support_request_id
                 AND operator_release.hold_stream_version = support_hold.last_stream_version
             )
         )
       GROUP BY entry.order_id, entry.payment_id, entry.currency_code
     ) held`,
    [accountId],
  );

  return normalizeSignedMoneyAmount(result.rows[0]?.amount ?? "0");
}

/**
 * SUM of every 'sale' credit ledger entry posted within a calendar month --
 * the settlement-ledger side of platform-operations' tape-vs-ledger GMV
 * reconciliation drift alarm.
 *
 * This is NOT expected to equal pricing's gross Platform Daily Rollup GMV
 * for the same month: 'sale' credits are posted net of the marketplace
 * sales fee (see wallets/integrations/payment-source/payment-source-projection.ts,
 * which posts `payout.sellerItemNetAmount`), so the ledger total is
 * systematically lower than gross tape GMV by roughly the platform's take
 * rate, plus settlement-timing lag near the month boundary. The
 * reconciliation check this feeds compares the two against an expected
 * drift band, not equality -- see platform-operations'
 * insights-dashboards/read-model/reconciliation.ts.
 */
export async function getLedgerSaleCreditTotalForMonth(
  db: PgQueryable,
  params: Readonly<{ /** YYYY-MM */ yearMonth: string }>,
): Promise<string> {
  const result = await db.query<{ amount: string | null }>(
    `SELECT COALESCE(SUM(amount), 0)::numeric(14, 2) AS amount
     FROM settlement_ledger_entry_pages
     WHERE direction = 'credit'
       AND kind = 'sale'
       AND date_trunc('month', posted_at) = to_date($1, 'YYYY-MM')`,
    [params.yearMonth],
  );

  return result.rows[0]?.amount ?? "0.00";
}

/** Whether an entry of the account's wallet is in the read model. Its row is written together with the balance it moved. */
export async function hasLedgerEntry(
  db: PgQueryable,
  params: Readonly<{ accountId: string; ledgerEntryId: string }>,
): Promise<boolean> {
  const result = await db.query(
    `SELECT 1 FROM settlement_ledger_entry_pages WHERE ledger_entry_id = $1 AND account_id = $2`,
    [params.ledgerEntryId, params.accountId],
  );
  return result.rows.length > 0;
}

/** A refund reservation, a paid refund the wallet did not debit, or a lost card dispute on added funds. */
export type SettlementPrepaidItemRow = Readonly<{
  account_id: string;
  item_kind: "refund-reservation" | "refund-exception" | "dispute";
  item_id: string;
  funding_id: string;
  refund_id: string | null;
  amount: string;
  fee_amount: string | null;
  status: "active" | "committed" | "released" | "open" | "pending" | "applied";
  reason: string | null;
  opened_at: string;
  closed_at: string | null;
  updated_at: string;
}>;

/**
 * A Wallet Funding fact that was set aside instead of being applied to the wallet. It stays until an
 * operator has settled what the account is owed; nothing applies it automatically.
 */
export type SettlementHeldFundingFactRow = Readonly<{
  event_id: string;
  event_type: string;
  account_id: string;
  funding_id: string;
  held_reason: string;
  /** The operator who last set this row aside or returned it, when one did. */
  operator_user_id: string | null;
  operator_action_at: string | null;
  /**
   * Who last set this fact's funding aside, why and when. Present on every fact held because an
   * operator set its funding aside, also on later facts that were held with it. Null otherwise.
   */
  set_aside: Readonly<{ by: string; reason: string; at: string }> | null;
  kept_at: string;
}>;

/**
 * A kept Wallet Funding fact that could not be applied when it was last tried. It is the oldest
 * waiting fact of its account, and that account's later facts wait behind it. It is tried again at
 * `next_attempt_at`.
 */
export type SettlementFailingFundingFactRow = Readonly<{
  event_id: string;
  event_type: string;
  account_id: string;
  funding_id: string;
  attempt_count: number;
  next_attempt_at: string;
  /** Why it could not be applied when it was last tried, when that is known. */
  last_failure_reason: string | null;
  /** Until when a pass that began applying it may still finish. It cannot be set aside before then. */
  applying_until: string | null;
  kept_at: string;
}>;

/**
 * One operator action on a kept Wallet Funding fact. It stays after the fact has been returned or
 * applied. `by` is null only for `applied`: a pass removed a fact that was set aside while that
 * pass was already applying it.
 */
export type SettlementKeptFundingFactActionRow = Readonly<{
  action_id: string;
  action: "set-aside" | "returned" | "applied";
  event_id: string;
  event_type: string;
  account_id: string;
  funding_id: string;
  /** How many kept facts the action changed. */
  fact_count: number;
  by: string | null;
  reason: string;
  at: string;
}>;

export type SettlementOpenPrepaidItems = Readonly<{
  items: SettlementPrepaidItemRow[];
  total: number;
  /** Every Wallet Funding fact not yet applied, waiting or held. */
  kept_funding_fact_count: number;
  held_funding_fact_count: number;
  /** One page of the held facts, oldest first. */
  held_funding_facts: SettlementHeldFundingFactRow[];
  /** Waiting facts that have failed at least once and are still kept. */
  failing_funding_fact_count: number;
  /** One page of the failing facts, the ones that have failed most often first. */
  failing_funding_facts: SettlementFailingFundingFactRow[];
  /** Every operator action on a kept fact, including those on facts since returned or applied. */
  kept_funding_fact_action_count: number;
  /** One page of those actions, newest first. */
  kept_funding_fact_actions: SettlementKeptFundingFactActionRow[];
}>;

/**
 * What an operator needs to look at for Prepaid Balance, oldest first: refund reservations that have
 * not ended, paid refunds that matched no reservation, and lost disputes not yet taken back. Also
 * counts Wallet Funding facts still kept from a time Prepaid Balance was off, and lists the ones
 * that are held for an operator, the ones that keep failing, and what operators did to kept facts.
 * Each of the four lists is one page of `limit` rows, from its own offset.
 */
export async function listOpenPrepaidItems(
  db: PgQueryable,
  params: Readonly<{
    limit?: number;
    offset?: number;
    heldOffset?: number;
    failingOffset?: number;
    actionsOffset?: number;
  }> = {},
): Promise<SettlementOpenPrepaidItems> {
  const limit = Math.min(Math.max(Math.trunc(params.limit ?? 50) || 50, 1), 200);
  const from = (value: number | undefined) => Math.max(Math.trunc(value ?? 0) || 0, 0);
  const offset = from(params.offset);
  const [items, totals, held, failing, actions] = await Promise.all([
    db.query<SettlementPrepaidItemRow>(
      `SELECT account_id, item_kind, item_id, funding_id, refund_id,
              amount::text AS amount, fee_amount::text AS fee_amount, status, reason,
              opened_at, closed_at, updated_at
       FROM settlement_wallet_prepaid_items
       WHERE status IN ('active', 'open', 'pending')
       ORDER BY opened_at ASC, account_id ASC, item_kind ASC, item_id ASC
       LIMIT $1 OFFSET $2`,
      [limit, offset],
    ),
    db.query<{
      open_items: string;
      kept_facts: string;
      held_facts: string;
      failing_facts: string;
      fact_actions: string;
    }>(
      `SELECT
         (SELECT COUNT(*) FROM settlement_wallet_prepaid_items
           WHERE status IN ('active', 'open', 'pending'))::text AS open_items,
         (SELECT COUNT(*) FROM settlement_wallet_funding_kept_facts)::text AS kept_facts,
         (SELECT COUNT(*) FROM settlement_wallet_funding_kept_facts
           WHERE held_reason IS NOT NULL)::text AS held_facts,
         (SELECT COUNT(*) FROM settlement_wallet_funding_kept_facts
           WHERE held_reason IS NULL AND attempt_count > 0)::text AS failing_facts,
         (SELECT COUNT(*) FROM settlement_wallet_funding_kept_fact_actions)::text AS fact_actions`,
    ),
    // A fact held with its funding carries no operator of its own, so the funding's last set-aside
    // is read for every fact held for that reason.
    db.query<
      Omit<SettlementHeldFundingFactRow, "set_aside"> &
        Readonly<{ set_aside_by: string | null; set_aside_reason: string | null; set_aside_at: Date | string | null }>
    >(
      `SELECT kept.event_id, kept.event_type, kept.account_id, kept.funding_id, kept.held_reason,
              kept.operator_user_id, kept.operator_action_at, kept.kept_at,
              aside.operator_user_id AS set_aside_by, aside.reason AS set_aside_reason,
              aside.acted_at AS set_aside_at
       FROM settlement_wallet_funding_kept_facts kept
       LEFT JOIN LATERAL (
         SELECT action.operator_user_id, action.reason, action.acted_at
         FROM settlement_wallet_funding_kept_fact_actions action
         WHERE kept.held_reason = 'set-aside-by-operator'
           AND action.account_id = kept.account_id AND action.funding_id = kept.funding_id
           AND action.action = 'set-aside'
         ORDER BY action.action_sequence DESC
         LIMIT 1
       ) aside ON true
       WHERE kept.held_reason IS NOT NULL
       ORDER BY kept.kept_sequence ASC
       LIMIT $1 OFFSET $2`,
      [limit, from(params.heldOffset)],
    ),
    db.query<SettlementFailingFundingFactRow>(
      `SELECT event_id, event_type, account_id, funding_id, attempt_count, next_attempt_at,
              last_failure_reason, applying_until, kept_at
       FROM settlement_wallet_funding_kept_facts
       WHERE held_reason IS NULL AND attempt_count > 0
       ORDER BY attempt_count DESC, kept_sequence ASC
       LIMIT $1 OFFSET $2`,
      [limit, from(params.failingOffset)],
    ),
    db.query<SettlementKeptFundingFactActionRow>(
      `SELECT action_sequence::text AS action_id, action, event_id, event_type, account_id, funding_id,
              fact_count, operator_user_id AS by, reason, acted_at AS at
       FROM settlement_wallet_funding_kept_fact_actions
       ORDER BY action_sequence DESC
       LIMIT $1 OFFSET $2`,
      [limit, from(params.actionsOffset)],
    ),
  ]);
  return {
    items: items.rows,
    total: Number(totals.rows[0]?.open_items ?? 0),
    kept_funding_fact_count: Number(totals.rows[0]?.kept_facts ?? 0),
    held_funding_fact_count: Number(totals.rows[0]?.held_facts ?? 0),
    held_funding_facts: held.rows.map(({ set_aside_by, set_aside_reason, set_aside_at, ...fact }) => ({
      ...fact,
      set_aside:
        set_aside_by !== null && set_aside_reason !== null && set_aside_at !== null
          ? { by: set_aside_by, reason: set_aside_reason, at: new Date(set_aside_at).toISOString() }
          : null,
    })),
    failing_funding_fact_count: Number(totals.rows[0]?.failing_facts ?? 0),
    failing_funding_facts: failing.rows,
    kept_funding_fact_action_count: Number(totals.rows[0]?.fact_actions ?? 0),
    kept_funding_fact_actions: actions.rows,
  };
}

/** Whether a report about money the account added by card is kept and not yet recorded in its wallet. */
export async function hasKeptWalletFundingFacts(db: PgQueryable, accountId: string): Promise<boolean> {
  const result = await db.query<{ kept: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM settlement_wallet_funding_kept_facts WHERE account_id = $1) AS kept",
    [accountId],
  );
  return result.rows[0]?.kept === true;
}
