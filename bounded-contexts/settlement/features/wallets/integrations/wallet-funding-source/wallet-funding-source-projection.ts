import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { normalizeCurrencyCode } from "../../../../support/runtime-support/common";
import type { WalletServices } from "../../api/runtime";

/** The wallet writes this reaction drives. A port so it can be tested with a fake. */
export type WalletFundingSourcePort = Pick<
  WalletServices,
  | "prepaidBalanceEnabled"
  | "creditPrepaidFunding"
  | "commitPrepaidRefund"
  | "creditPrepaidRefundFailure"
  | "recordPrepaidDisputeLost"
  | "loadWalletState"
>;

type WalletFundingPayloads = Pick<
  ChaseSetsEventPayloads,
  | "payments.wallet-funding-captured"
  | "payments.wallet-funding-refunded"
  | "payments.wallet-funding-refund-failed"
  | "payments.wallet-funding-dispute-recorded"
>;

/** One Payments fact that moves Prepaid Balance, with everything needed to apply it later. */
export type WalletFundingFact = {
  [TEventType in keyof WalletFundingPayloads]: Readonly<{
    eventId: string;
    eventType: TEventType;
    accountId: string;
    fundingId: string;
    data: WalletFundingPayloads[TEventType];
    context: EventStoreContext;
  }>;
}[keyof WalletFundingPayloads];

/**
 * Why a kept fact is set aside and never applied by itself. Payments reports a paid refund only
 * for a reservation Settlement granted, and Settlement grants one only against a credited lot. So a
 * paid refund of a funding that was never credited here is a refund nothing here authorized:
 * crediting that funding in full would show money that has already gone back to the card.
 */
export const KEPT_FACT_HOLD_REASON = "refund-without-reservation";

/**
 * Why a refund's failure fact is set aside: Payments has a report on record that the refund was
 * paid after all, so returning its money to the balance could leave it in two places. Only that
 * fact is held. The funding's other facts still apply.
 */
export const REFUND_FAILURE_CONTRADICTED_HOLD_REASON = "refund-failure-contradicted";

/**
 * Asks Payments whether a failed refund's money may be returned to the balance now. `contradicted`:
 * a report that the refund was paid is on record against the failure. `unverified`: such a report
 * has arrived and the processor has not been read for it yet. Null: nothing stands against it.
 */
export type WalletFundingRefundHoldReader = (
  fundingId: string,
  refundId: string,
) => Promise<"contradicted" | "unverified" | null>;

/**
 * Facts that arrived while Prepaid Balance was turned off, or behind a fact of their account that
 * could not be applied yet. They are kept in arrival order and applied, oldest first, once it is
 * turned on. A fact is removed only after it has been applied. A held fact stays until an operator
 * has dealt with it and is never applied automatically.
 *
 * An account whose oldest waiting fact could not be applied is tried again later, not on every
 * pass: the wait starts at one minute, doubles with each failure and stops growing at one hour. It
 * is recorded on that oldest fact, so it ends when the fact is applied.
 */
export type KeptWalletFundingFactStore = Readonly<{
  /** Keeps a fact to apply later, or holds it for an operator when `heldReason` is given. */
  keep(fact: WalletFundingFact, heldReason?: string): Promise<void>;
  /** One account's facts that wait to be applied, in arrival order. Held facts are left out. */
  listForAccount(accountId: string): Promise<readonly WalletFundingFact[]>;
  /**
   * The accounts whose waiting facts may be tried at `now`: first those that have not failed, by
   * their oldest fact, then those whose wait has ended, by when it ended. An account still waiting
   * after a failure is left out, so accounts that keep failing never take the place of others.
   */
  listDueAccounts(limit: number, now: string): Promise<readonly string[]>;
  /** Whether this account's waiting facts are still waiting, at `now`, after a failure. */
  waitsAfterFailure(accountId: string, now: string): Promise<boolean>;
  /** Records that this account's oldest waiting fact could not be applied at `now`. */
  recordFailure(accountId: string, now: string): Promise<void>;
  /** The fundings of this account that are held as a whole (see `KEPT_FACT_HOLD_REASON`). */
  listHeldFundingIds(accountId: string): Promise<readonly string[]>;
  hold(eventId: string, heldReason: string): Promise<void>;
  remove(eventId: string): Promise<void>;
  /** Every kept fact, waiting or held. */
  count(): Promise<number>;
}>;

/** A kept row read back in the shape it was kept from. */
type KeptFactRow = Readonly<{ fact: WalletFundingFact }>;

const KEPT_FACT = `jsonb_build_object(
           'eventId', event_id,
           'eventType', event_type,
           'accountId', account_id,
           'fundingId', funding_id,
           'data', event_data,
           'context', event_context
         ) AS fact`;

/** How long an account waits after its first failure, and the longest it ever waits, in seconds. */
const KEPT_FACT_FIRST_RETRY_SECONDS = 60;
const KEPT_FACT_LONGEST_RETRY_SECONDS = 60 * 60;

export function createKeptWalletFundingFactStore(db: PgQueryable): KeptWalletFundingFactStore {
  return {
    async keep(fact, heldReason) {
      await db.query(
        `INSERT INTO settlement_wallet_funding_kept_facts (
           event_id, event_type, account_id, funding_id, event_data, event_context, held_reason
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)
         ON CONFLICT (event_id) DO NOTHING`,
        [
          fact.eventId,
          fact.eventType,
          fact.accountId,
          fact.fundingId,
          JSON.stringify(fact.data),
          JSON.stringify(fact.context),
          heldReason ?? null,
        ],
      );
    },
    async listForAccount(accountId) {
      const result = await db.query<KeptFactRow>(
        `SELECT ${KEPT_FACT} FROM settlement_wallet_funding_kept_facts
         WHERE account_id = $1 AND held_reason IS NULL ORDER BY kept_sequence ASC`,
        [accountId],
      );
      return result.rows.map((row) => row.fact);
    },
    async listDueAccounts(limit, now) {
      const result = await db.query<{ account_id: string }>(
        `SELECT account_id FROM (
           SELECT DISTINCT ON (account_id) account_id, kept_sequence, next_attempt_at
           FROM settlement_wallet_funding_kept_facts
           WHERE held_reason IS NULL
           ORDER BY account_id ASC, kept_sequence ASC
         ) oldest
         WHERE next_attempt_at IS NULL OR next_attempt_at <= $2::timestamptz
         ORDER BY next_attempt_at ASC NULLS FIRST, kept_sequence ASC
         LIMIT $1`,
        [limit, now],
      );
      return result.rows.map((row) => row.account_id);
    },
    async waitsAfterFailure(accountId, now) {
      const result = await db.query<{ waits: boolean }>(
        `SELECT COALESCE(next_attempt_at > $2::timestamptz, false) AS waits
         FROM settlement_wallet_funding_kept_facts
         WHERE account_id = $1 AND held_reason IS NULL
         ORDER BY kept_sequence ASC LIMIT 1`,
        [accountId, now],
      );
      return result.rows[0]?.waits === true;
    },
    async recordFailure(accountId, now) {
      // The first wait, then double each time, never more than the longest wait.
      await db.query(
        `UPDATE settlement_wallet_funding_kept_facts
         SET attempt_count = attempt_count + 1,
             next_attempt_at = $2::timestamptz
               + make_interval(secs => LEAST($4::int, $3::int * power(2, LEAST(attempt_count, 20))))
         WHERE event_id = (
           SELECT event_id FROM settlement_wallet_funding_kept_facts
           WHERE account_id = $1 AND held_reason IS NULL
           ORDER BY kept_sequence ASC LIMIT 1
         )`,
        [accountId, now, KEPT_FACT_FIRST_RETRY_SECONDS, KEPT_FACT_LONGEST_RETRY_SECONDS],
      );
    },
    async listHeldFundingIds(accountId) {
      const result = await db.query<{ funding_id: string }>(
        `SELECT DISTINCT funding_id FROM settlement_wallet_funding_kept_facts
         WHERE account_id = $1 AND held_reason = $2`,
        [accountId, KEPT_FACT_HOLD_REASON],
      );
      return result.rows.map((row) => row.funding_id);
    },
    async hold(eventId, heldReason) {
      await db.query(
        `UPDATE settlement_wallet_funding_kept_facts SET held_reason = $2
         WHERE event_id = $1 AND held_reason IS NULL`,
        [eventId, heldReason],
      );
    },
    async remove(eventId) {
      await db.query("DELETE FROM settlement_wallet_funding_kept_facts WHERE event_id = $1", [eventId]);
    },
    async count() {
      const result = await db.query<{ kept: string }>(
        "SELECT COUNT(*)::text AS kept FROM settlement_wallet_funding_kept_facts",
      );
      return Number(result.rows[0]?.kept ?? 0);
    },
  };
}

function eventContext(event: {
  tenantId: EventStoreContext["tenantId"];
  audit: EventStoreContext["audit"];
  trace: EventStoreContext["trace"];
}): EventStoreContext {
  return { tenantId: event.tenantId, audit: event.audit, trace: event.trace };
}

/** Applies one fact through the wallet commands. Each is decided once per funding, refund or dispute. */
async function applyWalletFundingFact(wallets: WalletFundingSourcePort, fact: WalletFundingFact): Promise<void> {
  switch (fact.eventType) {
    case "payments.wallet-funding-captured": {
      const { data } = fact;
      await wallets.creditPrepaidFunding(
        {
          accountId: data.accountId,
          fundingId: data.fundingId,
          requestedAmount: data.requestedAmount,
          feeAmount: data.feeAmount,
          grossAmount: data.grossAmount,
          currencyCode: normalizeCurrencyCode(data.currencyCode),
          capturedAt: data.occurredAt,
        },
        fact.context,
      );
      return;
    }
    case "payments.wallet-funding-refunded": {
      const { data } = fact;
      await wallets.commitPrepaidRefund(
        {
          accountId: data.accountId,
          reservationId: data.reservationId,
          fundingId: data.fundingId,
          refundId: data.refundId,
          amount: data.refundAmount,
          // Passed as written: a currency the wallet does not hold is recorded as a mismatch.
          currencyCode: data.currencyCode,
          factId: data.factId,
          committedAt: data.occurredAt,
          processorRefundReference: data.processorRefundReference,
        },
        fact.context,
      );
      return;
    }
    case "payments.wallet-funding-refund-failed": {
      const { data } = fact;
      await wallets.creditPrepaidRefundFailure(
        {
          accountId: data.accountId,
          reservationId: data.reservationId,
          fundingId: data.fundingId,
          refundId: data.refundId,
          amount: data.refundAmount,
          // Passed as written: a currency the wallet does not hold is recorded as a mismatch.
          currencyCode: data.currencyCode,
          processorRefundReference: data.processorRefundReference,
          failureReason: data.failureReason,
          failureBalanceTransactionReference: data.failureBalanceTransactionReference,
          factId: data.factId,
          creditedAt: data.occurredAt,
        },
        fact.context,
      );
      return;
    }
    case "payments.wallet-funding-dispute-recorded": {
      const { data } = fact;
      await wallets.recordPrepaidDisputeLost(
        {
          accountId: data.accountId,
          disputeId: data.disputeId,
          fundingId: data.fundingId,
          disputeAmount: data.disputeAmount,
          disputeFeeAmount: data.disputeFeeAmount,
          currencyCode: normalizeCurrencyCode(data.currencyCode),
          recordedAt: data.occurredAt,
        },
        fact.context,
      );
      return;
    }
  }
}

/** How many other accounts with kept facts one arriving fact also catches up. */
const KEPT_ACCOUNTS_PER_ARRIVAL = 25;

export type KeptWalletFundingFactsResult = Readonly<{ applied: number; held: number; failed: number }>;

/**
 * Applies one account's waiting facts in the order they arrived, then `arriving` if there is one.
 *
 * Order is what keeps the wallet exact: a funding is credited before its refund is committed or
 * its lost dispute is taken back, so the balance never shows money that has already left. Every
 * step is a wallet command decided once per funding, refund or dispute, so repeating a fact, or two
 * workers applying the same one, changes nothing.
 *
 * One case cannot be made exact by order: a paid refund of a funding that was never credited here
 * (see `KEPT_FACT_HOLD_REASON`). That funding is not credited. Its facts, and any later fact about
 * it, are held for an operator instead, and the account's other fundings still apply.
 *
 * A refund's failure fact is applied only when Payments says nothing stands against it (see
 * `WalletFundingRefundHoldReader`). With a contradiction on record that one fact is held for an
 * operator. While a report is unchecked, or Payments cannot be asked, the fact waits: it is kept
 * and tried again, with the account's later facts behind it, and credits nothing meanwhile.
 *
 * A failure while the waiting facts are applied, and a failure fact that has to wait, are thrown as
 * `WaitingFactsFailed`, so a caller can tell them from a failure of `arriving` itself.
 */
class WaitingFactsFailed extends Error {
  constructor(readonly reason: unknown) {
    super("An account's kept wallet funding facts could not be applied.");
  }
}

/** Whether a fact may be applied now, must be held for an operator, or (thrown) has to wait. */
async function refundFailureGate(
  fact: WalletFundingFact,
  refundHold: WalletFundingRefundHoldReader | undefined,
): Promise<"apply" | "hold"> {
  if (fact.eventType !== "payments.wallet-funding-refund-failed") return "apply";
  if (!refundHold) throw new Error("A failed refund is not returned to the balance while Payments cannot be asked.");
  const hold = await refundHold(fact.fundingId, fact.data.refundId);
  if (hold === "contradicted") return "hold";
  if (hold !== null)
    throw new Error("A failed refund is not returned to the balance while a report that it was paid is unchecked.");
  return "apply";
}

async function applyAccountFacts(
  wallets: WalletFundingSourcePort,
  kept: KeptWalletFundingFactStore,
  accountId: string,
  arriving: WalletFundingFact | null,
  tally: { applied: number; held: number },
  refundHold: WalletFundingRefundHoldReader | undefined,
): Promise<void> {
  const waiting = await kept.listForAccount(accountId);
  const heldFundingIds = new Set(await kept.listHeldFundingIds(accountId));
  try {
    const waitingCredit = new Set(
      waiting.filter((fact) => fact.eventType === "payments.wallet-funding-captured").map((fact) => fact.fundingId),
    );
    const refundedBeforeCredit = (arriving ? [...waiting, arriving] : waiting).filter(
      (fact) => fact.eventType === "payments.wallet-funding-refunded" && waitingCredit.has(fact.fundingId),
    );
    if (refundedBeforeCredit.length > 0) {
      // A replayed capture of a funding the wallet already holds is not a funding that was never
      // credited, so the wallet is asked, not the kept facts.
      const { prepaidLots } = await wallets.loadWalletState(accountId as AccountId);
      for (const fact of refundedBeforeCredit) {
        if (!prepaidLots.some((lot) => lot.fundingId === fact.fundingId)) heldFundingIds.add(fact.fundingId);
      }
    }
    for (const fact of waiting) {
      if (heldFundingIds.has(fact.fundingId)) {
        await kept.hold(fact.eventId, KEPT_FACT_HOLD_REASON);
        tally.held += 1;
        continue;
      }
      if ((await refundFailureGate(fact, refundHold)) === "hold") {
        await kept.hold(fact.eventId, REFUND_FAILURE_CONTRADICTED_HOLD_REASON);
        tally.held += 1;
        continue;
      }
      await applyWalletFundingFact(wallets, fact);
      await kept.remove(fact.eventId);
      tally.applied += 1;
    }
  } catch (error) {
    if (waiting.length === 0) throw error;
    throw new WaitingFactsFailed(error);
  }
  if (!arriving) return;
  if (heldFundingIds.has(arriving.fundingId)) {
    await kept.keep(arriving, KEPT_FACT_HOLD_REASON);
    tally.held += 1;
    return;
  }
  let gate: "apply" | "hold";
  try {
    gate = await refundFailureGate(arriving, refundHold);
  } catch (error) {
    // Kept and tried again, like a fact behind one that failed. It is not a fault of the event.
    throw new WaitingFactsFailed(error);
  }
  if (gate === "hold") {
    await kept.keep(arriving, REFUND_FAILURE_CONTRADICTED_HOLD_REASON);
    tally.held += 1;
    return;
  }
  await applyWalletFundingFact(wallets, arriving);
  tally.applied += 1;
}

/**
 * Applies kept facts for up to `limit` accounts: first accounts that have not failed, starting with
 * the one whose fact has waited longest, then accounts whose wait after a failure has ended. Each
 * account's facts are applied in arrival order (see `applyAccountFacts`). A fact that cannot be
 * applied stays kept, with every later fact of that account, so an account's facts are never
 * applied out of order. That account is tried again after a wait that grows to at most an hour (see
 * `KeptWalletFundingFactStore`), and it never stops being tried. Other accounts go on. Does
 * nothing while Prepaid Balance is off.
 *
 * It runs when a worker starts, after every arriving fact, and on Settlement's payout
 * reconciliation schedule. All are safe to repeat and to run at the same time on two workers.
 */
export async function applyKeptWalletFundingFacts(
  wallets: WalletFundingSourcePort,
  kept: KeptWalletFundingFactStore,
  options: Readonly<{
    limit: number;
    onFailure?: (accountId: string, error: unknown) => void;
    now?: () => Date;
    /** Without it a refund's failure fact waits and credits nothing. */
    refundHold?: WalletFundingRefundHoldReader;
  }>,
): Promise<KeptWalletFundingFactsResult> {
  if (!wallets.prepaidBalanceEnabled()) return { applied: 0, held: 0, failed: 0 };
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const tally = { applied: 0, held: 0 };
  let failed = 0;
  for (const accountId of await kept.listDueAccounts(options.limit, now())) {
    try {
      await applyAccountFacts(wallets, kept, accountId, null, tally, options.refundHold);
    } catch (error) {
      failed += 1;
      await kept.recordFailure(accountId, now());
      options.onFailure?.(accountId, error instanceof WaitingFactsFailed ? error.reason : error);
    }
  }
  return { ...tally, failed };
}

/**
 * Turns Payments' Wallet Funding facts into the account's Prepaid Balance. Every effect is a wallet
 * command, and each is decided once per funding, refund or dispute, so a redelivered or replayed
 * fact changes nothing.
 *
 * - captured: credits the requested amount as that funding's lot. The card fee is not credited.
 * - refunded: commits the refund's reservation through the same command the refund authority uses.
 *   A fact that matches no exact open reservation is recorded on the wallet as an exception and
 *   debits nothing; the fact is not rejected, so later facts of that funding still apply.
 * - refund failed: returns a committed refund's money to its lot through the same command the refund
 *   authority uses. Payments reports it after the refund's own fact, so the commit is decided first.
 *   A report that matches no exact committed reservation is recorded as an exception and credits
 *   nothing. Before any credit Payments is asked whether a report that the refund was paid stands
 *   against the failure (`options.refundHold`); see `applyAccountFacts` for what follows.
 * - dispute lost: records the disputed amount and the processor's dispute fee to be taken back.
 *   An opened or won dispute moves no money and is not kept.
 *
 * While Prepaid Balance is off (see `PREPAID_BALANCE_SETTING`) a fact writes nothing to any wallet:
 * it is kept in `settlement_wallet_funding_kept_facts` and the reaction moves on, so the group
 * stays converged. That is also what happens when it is turned off again after being on. Once it is
 * on, an arriving fact first applies the facts kept for its account, in the order they arrived,
 * and then catches up a bounded number of other accounts.
 *
 * When the account's kept facts cannot be applied, or are waiting after a failure, the arriving
 * fact is kept behind them and the reaction moves on. Its place in the account's order is the
 * same as if it had been applied after them, and its own stream is not stopped by another
 * funding's failure. A fact that fails with nothing kept before it still fails here, so the
 * projection retries it as it does any other event.
 */
export function buildSettlementWalletFundingSourceHandlers(
  wallets: WalletFundingSourcePort,
  kept: KeptWalletFundingFactStore,
  options: Readonly<{ now?: () => Date; refundHold?: WalletFundingRefundHoldReader }> = {},
): ProjectorHandlerMap {
  const now = () => (options.now?.() ?? new Date()).toISOString();
  const handle = async (fact: WalletFundingFact) => {
    if (!wallets.prepaidBalanceEnabled()) {
      await kept.keep(fact);
      return;
    }
    if (await kept.waitsAfterFailure(fact.accountId, now())) {
      await kept.keep(fact);
    } else {
      try {
        await applyAccountFacts(wallets, kept, fact.accountId, fact, { applied: 0, held: 0 }, options.refundHold);
      } catch (error) {
        if (!(error instanceof WaitingFactsFailed)) throw error;
        await kept.keep(fact);
        await kept.recordFailure(fact.accountId, now());
      }
    }
    await applyKeptWalletFundingFacts(wallets, kept, {
      limit: KEPT_ACCOUNTS_PER_ARRIVAL,
      ...(options.now ? { now: options.now } : {}),
      ...(options.refundHold ? { refundHold: options.refundHold } : {}),
    });
  };
  const identity = (
    event: Parameters<typeof eventContext>[0] &
      Readonly<{ id: string; data: Readonly<{ accountId: string; fundingId: string }> }>,
  ) => ({
    eventId: event.id,
    accountId: event.data.accountId,
    fundingId: event.data.fundingId,
    context: eventContext(event),
  });
  return defineProjectorHandlers<WalletFundingPayloads>({
    "payments.wallet-funding-captured": (event) =>
      handle({ ...identity(event), eventType: "payments.wallet-funding-captured", data: event.data }),
    "payments.wallet-funding-refunded": (event) =>
      handle({ ...identity(event), eventType: "payments.wallet-funding-refunded", data: event.data }),
    "payments.wallet-funding-refund-failed": (event) =>
      handle({ ...identity(event), eventType: "payments.wallet-funding-refund-failed", data: event.data }),
    "payments.wallet-funding-dispute-recorded": async (event) => {
      if (event.data.lifecycle !== "lost") return;
      await handle({ ...identity(event), eventType: "payments.wallet-funding-dispute-recorded", data: event.data });
    },
  });
}

/** The hold reader as an option, from the port a host binds. Without the port there is none. */
export function walletFundingRefundHoldOption(
  port: Readonly<{ refundSettlementHold: WalletFundingRefundHoldReader }> | undefined,
): Readonly<{ refundHold?: WalletFundingRefundHoldReader }> {
  return port ? { refundHold: (fundingId, refundId) => port.refundSettlementHold(fundingId, refundId) } : {};
}

/** Accounts with kept facts one worker start catches up. More follow on the schedule. */
const KEPT_ACCOUNTS_PER_START = 500;

/**
 * Applies kept facts once, for a worker that starts with Prepaid Balance turned on. The setting is
 * changed by a deployment, which restarts every worker, so this picks up the captured fundings that
 * arrived while it was off without waiting for the schedule.
 */
export function applyKeptWalletFundingFactsAtStart(
  wallets: WalletFundingSourcePort,
  db: PgQueryable,
  refundHold?: WalletFundingRefundHoldReader,
) {
  return applyKeptWalletFundingFacts(wallets, createKeptWalletFundingFactStore(db), {
    limit: KEPT_ACCOUNTS_PER_START,
    ...(refundHold ? { refundHold } : {}),
  });
}
