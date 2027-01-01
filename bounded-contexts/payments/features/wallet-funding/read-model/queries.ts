import { withPgTransaction, type PgTransactionalPool, type PgQueryable } from "@chase-sets/event-core-postgres";
import { fundingRule, type WalletFundingId, type WalletFundingQuote, type WalletFundingState } from "../domain/domain";
import { addMoney, compareMoney, PaymentsDomainError, subtractMoney } from "../../../support/runtime-support/common";
import type { WalletFundingLimits } from "../api/limits-policy";
import type { PrepaidHolding } from "../api/prepaid-holdings";

/** What one more funding must fit under, with the holdings as they were when the request looked. */
export type WalletFundingAllowance = Readonly<{
  limits: WalletFundingLimits;
  holdings: readonly PrepaidHolding[];
  maximumBalanceAmount: string;
}>;

/** The longest one statement of a start, or its wait for the account's lock, may take. */
const RESERVATION_TIMEOUT = "5000ms";
/** The longest a start waits for its second look at the Wallet. */
const HOLDINGS_DEADLINE_MS = 5_000;
const balanceUnavailable = () => new PaymentsDomainError("funding_balance_unavailable", "funding_balance_unavailable");

async function withinDeadline<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(balanceUnavailable()), HOLDINGS_DEADLINE_MS);
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** How much more an account can add inside the rolling limit; never below zero. */
export async function walletFundingRemainingAmount(db: PgQueryable, accountId: string, limits: WalletFundingLimits) {
  const total = await db.query<{ amount: string }>(
    `SELECT COALESCE(sum(requested_amount), 0)::text AS amount
      FROM payments_wallet_funding_creation_reservations WHERE account_id = $1 AND NOT released
      AND created_at > now() - ($2::text || ' days')::interval`,
    [accountId, limits.rollingWindowDays],
  );
  const used = total.rows[0]?.amount ?? "0.00";
  return compareMoney(used, limits.rollingThirtyDayMaximumAmount) >= 0
    ? "0.00"
    : subtractMoney(limits.rollingThirtyDayMaximumAmount, used);
}
/**
 * How much more an account can add before it holds all it may; never below zero. A funding that was
 * started and not ended counts in full until the Wallet lists it, and then as what is left of it. The
 * holdings must be read before this is: a funding credited in between then counts too much, never
 * too little. `exceptFundingId` leaves out the reservation of the funding that is asking.
 */
export async function walletFundingBalanceRoom(
  db: PgQueryable,
  accountId: string,
  { holdings, maximumBalanceAmount }: Pick<WalletFundingAllowance, "holdings" | "maximumBalanceAmount">,
  exceptFundingId: WalletFundingId | null = null,
) {
  const started = await db.query<{ funding_id: string; amount: string }>(
    `SELECT funding_id, requested_amount::text AS amount
      FROM payments_wallet_funding_creation_reservations WHERE account_id = $1 AND NOT released`,
    [accountId],
  );
  const credited = new Set(holdings.map((holding) => holding.fundingId));
  const held = [
    ...holdings.map((holding) => holding.remainingAmount),
    ...started.rows
      .filter((row) => !credited.has(row.funding_id) && row.funding_id !== exceptFundingId)
      .map((row) => row.amount),
  ].reduce(addMoney, "0.00");
  return compareMoney(held, maximumBalanceAmount) >= 0 ? "0.00" : subtractMoney(maximumBalanceAmount, held);
}
/** Refuses an amount that does not fit under the account's rolling limit or the most it may hold. */
export async function requireWalletFundingRoom(
  db: PgQueryable,
  accountId: string,
  requestedAmount: string,
  allowance: WalletFundingAllowance,
) {
  fundingRule(
    compareMoney(requestedAmount, await walletFundingRemainingAmount(db, accountId, allowance.limits)) <= 0,
    "funding_rolling_limit_exceeded",
  );
  fundingRule(
    compareMoney(requestedAmount, await walletFundingBalanceRoom(db, accountId, allowance)) <= 0,
    "funding_balance_limit_exceeded",
  );
}
/** When each funding's payment was started. A funding whose payment never was is left out. */
export async function walletFundingStartTimes(
  db: PgQueryable,
  fundingIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  const started = await db.query<{ funding_id: string; created_at: string | Date }>(
    "SELECT funding_id, created_at FROM payments_wallet_funding_creation_reservations WHERE funding_id = ANY($1::text[])",
    [fundingIds],
  );
  return new Map(started.rows.map((row) => [row.funding_id, new Date(row.created_at).toISOString()]));
}
/**
 * Counts a funding against its account's limits. The account's lock lets one request at a time through,
 * and nothing but this connection is waited for while it is held. A wait for the lock or a statement
 * that takes too long refuses the start, with nothing written.
 */
export async function reserveWalletFundingCreation(
  pool: PgTransactionalPool,
  quote: WalletFundingQuote,
  allowance: WalletFundingAllowance,
) {
  return withPgTransaction(pool, async (db: PgQueryable) => {
    try {
      await db.query("SELECT set_config('lock_timeout', $1, true), set_config('statement_timeout', $1, true)", [
        RESERVATION_TIMEOUT,
      ]);
      await reserveUnderLock(db, quote, allowance);
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
      // PostgreSQL's lock_not_available and query_canceled: the timeouts set above.
      throw code === "55P03" || code === "57014" ? balanceUnavailable() : error;
    }
  });
}
async function reserveUnderLock(db: PgQueryable, quote: WalletFundingQuote, allowance: WalletFundingAllowance) {
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
    `payments.wallet-funding-limits:${quote.accountId}`,
  ]);
  const prior = await db.query<{ account_id: string; requested_amount: string; released: boolean }>(
    "SELECT account_id, requested_amount::text, released FROM payments_wallet_funding_creation_reservations WHERE funding_id = $1",
    [quote.fundingId],
  );
  if (prior.rows[0]) {
    fundingRule(
      prior.rows[0].account_id === quote.accountId &&
        prior.rows[0].requested_amount === quote.requestedAmount &&
        !prior.rows[0].released,
      "funding_creation_identity_conflict",
    );
    return;
  }
  await requireWalletFundingRoom(db, quote.accountId, quote.requestedAmount, allowance);
  await db.query(
    `INSERT INTO payments_wallet_funding_creation_reservations (funding_id, account_id, requested_amount, created_at)
      VALUES ($1,$2,$3,now())`,
    [quote.fundingId, quote.accountId, quote.requestedAmount],
  );
}
/**
 * Refuses a funding whose reservation is stored when it no longer fits under the most the account may
 * hold: money may have come back to the Wallet since the request first looked. Every funding looks here
 * after its own reservation is stored, so of two that do not fit together the later look sees both, and
 * they never both pass. No connection is held while the Wallet is read.
 */
export async function requireReservedFundingStillFits(
  db: PgQueryable,
  quote: WalletFundingQuote,
  maximumBalanceAmount: string,
  readHoldings: () => Promise<readonly PrepaidHolding[]>,
) {
  const holdings = await withinDeadline(readHoldings());
  const room = await walletFundingBalanceRoom(db, quote.accountId, { holdings, maximumBalanceAmount }, quote.fundingId);
  fundingRule(compareMoney(quote.requestedAmount, room) <= 0, "funding_balance_limit_exceeded");
}
export async function releaseWalletFundingCreation(db: PgQueryable, fundingId: WalletFundingId) {
  await db.query("UPDATE payments_wallet_funding_creation_reservations SET released = true WHERE funding_id = $1", [
    fundingId,
  ]);
}
/** A card payment can be disputed for up to 540 days, so one that nothing happened to for longer is left alone. */
const RETURNED_MONEY_CHECK_DAYS = 540;
/** How long until a payment is asked about again: after an answer, and after none that settles it. */
const RETURNED_MONEY_CHECK_HOURS = 24;
const RETURNED_MONEY_RETRY_HOURS = 1;
/** A captured funding to ask about, and when that was due as this read found it, to the microsecond. */
export type ReturnedMoneyCheck = Readonly<{ fundingId: WalletFundingId; dueAt: string | null }>;
/**
 * Captured fundings whose payment the processor is due to be asked about again, longest due first. A
 * rebuilt page counts as just changed, so a rebuild only makes the asking go on for longer. One the
 * processor still owes an answer for is asked about however old it is.
 */
export async function listWalletFundingsDueForReturnedMoneyCheck(
  db: PgQueryable,
  limit: number,
): Promise<readonly ReturnedMoneyCheck[]> {
  const rows = await db.query<{ funding_id: WalletFundingId; due_at: string | null }>(
    `SELECT c.funding_id, c.returned_money_check_at::text AS due_at FROM payments_wallet_funding_creation_reservations c
     JOIN payments_wallet_funding_pages p ON p.funding_id = c.funding_id
     WHERE p.state->>'capturedAt' IS NOT NULL
       AND (p.updated_at > now() - make_interval(days => $1) OR c.returned_money_unanswered_since IS NOT NULL)
       AND COALESCE(c.returned_money_check_at, c.created_at) <= now()
     ORDER BY COALESCE(c.returned_money_check_at, c.created_at), c.funding_id LIMIT $2`,
    [RETURNED_MONEY_CHECK_DAYS, limit],
  );
  return rows.rows.map((row) => ({ fundingId: row.funding_id, dueAt: row.due_at }));
}
/**
 * Says when a funding is asked about next, unless another pass has said so since it was read: a pass
 * that got no answer must not have its early retry put off by one that overlapped it.
 */
export async function scheduleReturnedMoneyCheck(db: PgQueryable, check: ReturnedMoneyCheck, answered: boolean) {
  await db.query(
    `UPDATE payments_wallet_funding_creation_reservations
     SET returned_money_check_at = now() + make_interval(hours => $3),
       returned_money_unanswered_since = CASE WHEN $4 THEN NULL ELSE COALESCE(returned_money_unanswered_since, now()) END
     WHERE funding_id = $1 AND returned_money_check_at IS NOT DISTINCT FROM $2::timestamptz`,
    [check.fundingId, check.dueAt, answered ? RETURNED_MONEY_CHECK_HOURS : RETURNED_MONEY_RETRY_HOURS, answered],
  );
}
export async function listWalletFundings(db: PgQueryable, accountId: string) {
  const rows = await db.query<{ funding_id: WalletFundingId; state: WalletFundingState }>(
    "SELECT funding_id, state FROM payments_wallet_funding_pages WHERE account_id = $1 ORDER BY funding_id DESC LIMIT 100",
    [accountId],
  );
  return rows.rows;
}
export async function fundingIdForProcessorReference(db: PgQueryable, reference: string) {
  const rows = await db.query<{ funding_id: WalletFundingId }>(
    "SELECT funding_id FROM payments_wallet_funding_pages WHERE processor_payment_reference = $1",
    [reference],
  );
  return rows.rows[0]?.funding_id ?? null;
}
