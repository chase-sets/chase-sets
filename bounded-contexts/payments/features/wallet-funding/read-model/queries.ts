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

/** The longest a start waits for the Wallet while it holds the account's lock and a connection. */
const HOLDINGS_DEADLINE_MS = 5_000;

async function withinDeadline<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new PaymentsDomainError("funding_balance_unavailable", "funding_balance_unavailable")),
      HOLDINGS_DEADLINE_MS,
    );
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

let lastReservation: Promise<unknown> = Promise.resolve();
/**
 * Runs one reservation at a time in this process. Each holds a connection while the Wallet is read
 * with another, from the same pool where the databases share one. Were several let in at once, they
 * could take every connection and then all wait for one more.
 */
function oneReservationAtATime<T>(reserve: () => Promise<T>): Promise<T> {
  const reservation = lastReservation.then(reserve, reserve);
  lastReservation = reservation;
  return reservation;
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
 * too little.
 */
export async function walletFundingBalanceRoom(
  db: PgQueryable,
  accountId: string,
  { holdings, maximumBalanceAmount }: Pick<WalletFundingAllowance, "holdings" | "maximumBalanceAmount">,
) {
  const started = await db.query<{ funding_id: string; amount: string }>(
    `SELECT funding_id, requested_amount::text AS amount
      FROM payments_wallet_funding_creation_reservations WHERE account_id = $1 AND NOT released`,
    [accountId],
  );
  const credited = new Set(holdings.map((holding) => holding.fundingId));
  const held = [
    ...holdings.map((holding) => holding.remainingAmount),
    ...started.rows.filter((row) => !credited.has(row.funding_id)).map((row) => row.amount),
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
 * Counts a funding against its account's limits. The account's lock lets one request at a time
 * through, and what the Wallet holds is read again under it, before the reservations are: money that
 * came back since the request first looked counts too.
 */
export function reserveWalletFundingCreation(
  pool: PgTransactionalPool,
  quote: WalletFundingQuote,
  allowance: Omit<WalletFundingAllowance, "holdings"> &
    Readonly<{ readHoldings: () => Promise<readonly PrepaidHolding[]> }>,
) {
  return oneReservationAtATime(() => reserveUnderLock(pool, quote, allowance));
}
async function reserveUnderLock(
  pool: PgTransactionalPool,
  quote: WalletFundingQuote,
  { readHoldings, ...allowance }: Parameters<typeof reserveWalletFundingCreation>[2],
) {
  return withPgTransaction(pool, async (db: PgQueryable) => {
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
    const holdings = await withinDeadline(readHoldings());
    await requireWalletFundingRoom(db, quote.accountId, quote.requestedAmount, { ...allowance, holdings });
    await db.query(
      `INSERT INTO payments_wallet_funding_creation_reservations (funding_id, account_id, requested_amount, created_at)
      VALUES ($1,$2,$3,now())`,
      [quote.fundingId, quote.accountId, quote.requestedAmount],
    );
  });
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
