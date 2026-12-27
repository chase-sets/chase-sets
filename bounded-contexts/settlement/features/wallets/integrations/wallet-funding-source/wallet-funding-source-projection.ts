import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { compareMoney, normalizeCurrencyCode, normalizeMoneyAmount } from "../../../../support/runtime-support/common";
import type { WalletServices } from "../../api/runtime";
import type { WalletState } from "../../domain/domain";
import { evaluatePrepaidRefundCommit, evaluatePrepaidRefundFailureCredit } from "../../domain/prepaid";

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
 * Why a kept fact is held once an operator has set it aside. An operator does that to the fact an
 * account is stuck on, when it can never be applied, so that the account's other fundings go on.
 * Later facts of the same funding are held for the same reason. Unlike a fact held for
 * `KEPT_FACT_HOLD_REASON`, an operator can return these to be applied again.
 */
export const KEPT_FACT_OPERATOR_HOLD_REASON = "set-aside-by-operator";

/** Who set a kept fact aside or returned it, why and when. */
export type KeptFactOperatorAction = Readonly<{ by: string; reason: string; at: string }>;

/** How often a waiting fact must have failed before an operator can set it aside. */
export const KEPT_FACT_SET_ASIDE_MIN_ATTEMPTS = 3;

/**
 * How long, in seconds, a pass that has begun applying a fact may still finish. An operator cannot
 * set the fact aside inside that time, so a fact is never answered as set aside while it is being
 * applied. It is far longer than a wallet command takes, and it ends by itself if the worker stops.
 */
export const KEPT_FACT_APPLYING_SECONDS = 2 * 60;

/** The reason recorded when a pass, not a person, removes a fact that was set aside while it was being applied. */
export const KEPT_FACT_APPLIED_AFTER_SET_ASIDE_REASON =
  "Applied by a pass that had begun before the fact was set aside. Nothing is left to settle by hand for it.";

/** One kept fact as it stands, for telling an operator why an action does not fit it. */
export type KeptFactState = Readonly<{
  fact: WalletFundingFact;
  heldReason: string | null;
  attemptCount: number;
  /** Until when a pass that began applying this fact may still finish. Null when none has begun. */
  applyingUntil: string | null;
}>;

export type KeptFactSetAsideRefusal =
  | Readonly<{ reason: "already-held" | "not-failing" }>
  | Readonly<{ reason: "being-applied"; retry_at: string }>;

/**
 * Why this fact cannot be set aside at `at`, or null when it can. The store's own statement decides;
 * this only puts a refusal into words.
 */
export function keptFactSetAsideRefusal(state: KeptFactState, at: string): KeptFactSetAsideRefusal | null {
  if (state.heldReason !== null) return { reason: "already-held" };
  if (state.attemptCount < KEPT_FACT_SET_ASIDE_MIN_ATTEMPTS) return { reason: "not-failing" };
  if (state.applyingUntil !== null && Date.parse(state.applyingUntil) > Date.parse(at))
    return { reason: "being-applied", retry_at: new Date(state.applyingUntil).toISOString() };
  return null;
}

/**
 * Whether the wallet already shows exactly what this fact does, so that applying it again would
 * change nothing. These are the cases in which the wallet's own commands write no event. A fact the
 * wallet refuses, such as a funding it holds for another amount, is not shown by it.
 */
export function walletShowsFact(state: WalletState, fact: WalletFundingFact): boolean {
  try {
    switch (fact.eventType) {
      case "payments.wallet-funding-captured": {
        const lot = state.prepaidLots.find((candidate) => candidate.fundingId === fact.fundingId);
        const requested = normalizeMoneyAmount(fact.data.requestedAmount, { fieldName: "Added funds amount" });
        return lot !== undefined && compareMoney(lot.requestedAmount, requested) === 0;
      }
      case "payments.wallet-funding-refunded": {
        const { data } = fact;
        const decision = evaluatePrepaidRefundCommit(state, {
          reservationId: data.reservationId,
          fundingId: data.fundingId,
          refundId: data.refundId,
          amount: normalizeMoneyAmount(data.refundAmount, { fieldName: "Refund amount" }),
          currencyCode: data.currencyCode,
        });
        if (decision.outcome === "committed") return true;
        return (
          decision.outcome === "exception" &&
          state.prepaidRefundExceptions.some(
            (exception) =>
              exception.reservationId === data.reservationId &&
              exception.factId === data.factId &&
              exception.reason === decision.reason,
          )
        );
      }
      case "payments.wallet-funding-refund-failed": {
        const { data } = fact;
        const decision = evaluatePrepaidRefundFailureCredit(state, {
          reservationId: data.reservationId,
          fundingId: data.fundingId,
          refundId: data.refundId,
          amount: normalizeMoneyAmount(data.refundAmount, { fieldName: "Refund amount" }),
          currencyCode: data.currencyCode,
          processorRefundReference: data.processorRefundReference,
        });
        if (decision.outcome === "credited") return true;
        return (
          decision.outcome === "exception" &&
          state.prepaidRefundExceptions.some(
            (exception) =>
              exception.reservationId === data.reservationId &&
              exception.factId === data.factId &&
              exception.reason === decision.reason,
          )
        );
      }
      case "payments.wallet-funding-dispute-recorded": {
        const { data } = fact;
        const recorded = state.prepaidDisputes.find((candidate) => candidate.disputeId === data.disputeId);
        return (
          recorded !== undefined &&
          recorded.fundingId === data.fundingId &&
          compareMoney(
            recorded.disputeAmount,
            normalizeMoneyAmount(data.disputeAmount, { fieldName: "Disputed amount", allowZero: true }),
          ) === 0 &&
          compareMoney(
            recorded.disputeFeeAmount,
            normalizeMoneyAmount(data.disputeFeeAmount, { fieldName: "Dispute fee", allowZero: true }),
          ) === 0
        );
      }
    }
  } catch {
    // Figures the wallet cannot read are figures it does not show.
    return false;
  }
}

/**
 * Facts that arrived while Prepaid Balance was turned off, or behind a fact of their account that
 * could not be applied yet. They are kept in arrival order and applied, oldest first, once it is
 * turned on. A fact is removed only after it has been applied. A held fact stays until an operator
 * has dealt with it and is never applied automatically. Later facts of a funding that has a held
 * fact are held for the same reason.
 *
 * An account whose oldest waiting fact could not be applied is tried again later, not on every
 * pass: the wait starts at one minute, doubles with each failure and stops growing at one hour. It
 * is recorded on that oldest fact, so it ends when the fact is applied.
 *
 * Every operator action is also written to `settlement_wallet_funding_kept_fact_actions`, in the
 * statement that changes the fact, and stays there after the fact has been returned or applied.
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
  /** Records that this account's oldest waiting fact could not be applied at `now`, and why. */
  recordFailure(accountId: string, now: string, reason?: string): Promise<void>;
  /**
   * The fundings of this account that are held as a whole, each with the reason its oldest such
   * held fact has. A fact held for `REFUND_FAILURE_CONTRADICTED_HOLD_REASON` holds only itself, so it
   * does not put its funding here.
   */
  listHeldFundings(accountId: string): Promise<readonly Readonly<{ fundingId: string; heldReason: string }>[]>;
  /**
   * Marks a waiting fact as being applied from `now` for `KEPT_FACT_APPLYING_SECONDS`, so that it
   * cannot be set aside while a wallet command for it may be under way. Answers `held` when the fact
   * has been held since it was listed, and `gone` when another worker has applied and removed it;
   * neither may be applied by the caller.
   */
  beginApplying(
    eventId: string,
    now: string,
  ): Promise<Readonly<{ outcome: "begun" | "gone" }> | Readonly<{ outcome: "held"; heldReason: string }>>;
  /** One kept fact as it stands, or null when no fact with this event id is kept. */
  find(eventId: string): Promise<KeptFactState | null>;
  /**
   * Holds the fact an account is stuck on, for `KEPT_FACT_OPERATOR_HOLD_REASON`, and records who did
   * it and why. Only a waiting fact that has failed `KEPT_FACT_SET_ASIDE_MIN_ATTEMPTS` times and is
   * not being applied can be set aside. It is its account's oldest waiting fact unless facts of
   * another funding were returned in front of it. Answers its account and funding, or null when
   * nothing was changed.
   */
  setAside(
    eventId: string,
    action: KeptFactOperatorAction,
  ): Promise<Readonly<{ accountId: string; fundingId: string }> | null>;
  /**
   * Returns every fact of the named fact's funding that is held for `KEPT_FACT_OPERATOR_HOLD_REASON`
   * to wait again, in the order they arrived and with no wait left from earlier failures, and
   * records who did it and why. Answers how many, which is none when the named fact is not held for
   * that reason.
   */
  returnToWaiting(eventId: string, action: KeptFactOperatorAction): Promise<number>;
  hold(eventId: string, heldReason: string): Promise<void>;
  /**
   * Removes a fact that has been applied. If an operator set it aside while it was being applied,
   * which only a pass that outlived `KEPT_FACT_APPLYING_SECONDS` allows, that is recorded at `now`
   * beside the operator's action, so the record never shows an applied fact as still set aside.
   */
  remove(eventId: string, now: string): Promise<void>;
  /** Every kept fact, waiting or held. */
  count(): Promise<number>;
}>;

/** A kept row read back in the shape it was kept from. */
type KeptFactRow = Readonly<{ fact: WalletFundingFact }>;

type KeptFactStateRow = KeptFactRow &
  Readonly<{ held_reason: string | null; attempt_count: number; applying_until: Date | string | null }>;

/** The longest failure reason kept on a row. */
const KEPT_FACT_FAILURE_REASON_LENGTH = 500;

const KEPT_FACT_ACTION_COLUMNS =
  "event_id, event_type, account_id, funding_id, action, fact_count, operator_user_id, reason, acted_at";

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
    async recordFailure(accountId, now, reason) {
      // The first wait, then double each time, never more than the longest wait.
      await db.query(
        `UPDATE settlement_wallet_funding_kept_facts
         SET attempt_count = attempt_count + 1,
             next_attempt_at = $2::timestamptz
               + make_interval(secs => LEAST($4::int, $3::int * power(2, LEAST(attempt_count, 20)))),
             last_failure_reason = $5
         WHERE event_id = (
           SELECT event_id FROM settlement_wallet_funding_kept_facts
           WHERE account_id = $1 AND held_reason IS NULL
           ORDER BY kept_sequence ASC LIMIT 1
         )`,
        [
          accountId,
          now,
          KEPT_FACT_FIRST_RETRY_SECONDS,
          KEPT_FACT_LONGEST_RETRY_SECONDS,
          reason === undefined ? null : reason.slice(0, KEPT_FACT_FAILURE_REASON_LENGTH),
        ],
      );
    },
    async listHeldFundings(accountId) {
      const result = await db.query<{ funding_id: string; held_reason: string }>(
        `SELECT DISTINCT ON (funding_id) funding_id, held_reason
         FROM settlement_wallet_funding_kept_facts
         WHERE account_id = $1 AND held_reason IS NOT NULL AND held_reason <> $2
         ORDER BY funding_id ASC, kept_sequence ASC`,
        [accountId, REFUND_FAILURE_CONTRADICTED_HOLD_REASON],
      );
      return result.rows.map((row) => ({ fundingId: row.funding_id, heldReason: row.held_reason }));
    },
    async beginApplying(eventId, now) {
      // Twice, because a fact that was held and returned between the two statements is waiting again.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const begun = await db.query(
          `UPDATE settlement_wallet_funding_kept_facts
           SET applying_until = $2::timestamptz + make_interval(secs => $3::int)
           WHERE event_id = $1 AND held_reason IS NULL
           RETURNING event_id`,
          [eventId, now, KEPT_FACT_APPLYING_SECONDS],
        );
        if (begun.rows.length > 0) return { outcome: "begun" };
        const kept = await db.query<{ held_reason: string | null }>(
          "SELECT held_reason FROM settlement_wallet_funding_kept_facts WHERE event_id = $1",
          [eventId],
        );
        const row = kept.rows[0];
        if (!row) return { outcome: "gone" };
        if (row.held_reason !== null) return { outcome: "held", heldReason: row.held_reason };
      }
      throw new Error("A kept wallet funding fact changed while it was being read.");
    },
    async find(eventId) {
      const result = await db.query<KeptFactStateRow>(
        `SELECT ${KEPT_FACT}, held_reason, attempt_count, applying_until
         FROM settlement_wallet_funding_kept_facts WHERE event_id = $1`,
        [eventId],
      );
      const row = result.rows[0];
      return row
        ? {
            fact: row.fact,
            heldReason: row.held_reason,
            attemptCount: row.attempt_count,
            applyingUntil: row.applying_until === null ? null : new Date(row.applying_until).toISOString(),
          }
        : null;
    },
    async setAside(eventId, action) {
      // One statement holds the fact and records the action, so neither exists without the other.
      const result = await db.query<{ account_id: string; funding_id: string }>(
        `WITH held AS (
           UPDATE settlement_wallet_funding_kept_facts
           SET held_reason = $2, operator_user_id = $3, operator_action_at = $4::timestamptz
           WHERE event_id = $1 AND held_reason IS NULL AND attempt_count >= $6
             AND (applying_until IS NULL OR applying_until <= $4::timestamptz)
           RETURNING event_id, event_type, account_id, funding_id
         ), recorded AS (
           INSERT INTO settlement_wallet_funding_kept_fact_actions (${KEPT_FACT_ACTION_COLUMNS})
           SELECT event_id, event_type, account_id, funding_id, 'set-aside', 1, $3, $5, $4::timestamptz
           FROM held
         )
         SELECT account_id, funding_id FROM held`,
        [
          eventId,
          KEPT_FACT_OPERATOR_HOLD_REASON,
          action.by,
          action.at,
          action.reason,
          KEPT_FACT_SET_ASIDE_MIN_ATTEMPTS,
        ],
      );
      const row = result.rows[0];
      return row ? { accountId: row.account_id, fundingId: row.funding_id } : null;
    },
    async returnToWaiting(eventId, action) {
      // One statement returns the funding's facts and records the action against the named fact.
      const result = await db.query<{ returned: number }>(
        `WITH returned AS (
           UPDATE settlement_wallet_funding_kept_facts kept
           SET held_reason = NULL, attempt_count = 0, next_attempt_at = NULL,
               applying_until = NULL, last_failure_reason = NULL,
               operator_user_id = $3, operator_action_at = $4::timestamptz
           FROM settlement_wallet_funding_kept_facts named
           WHERE named.event_id = $1 AND named.held_reason = $2
             AND kept.account_id = named.account_id AND kept.funding_id = named.funding_id
             AND kept.held_reason = $2
           RETURNING named.event_id, named.event_type, kept.account_id, kept.funding_id
         ), recorded AS (
           INSERT INTO settlement_wallet_funding_kept_fact_actions (${KEPT_FACT_ACTION_COLUMNS})
           SELECT event_id, event_type, account_id, funding_id, 'returned', COUNT(*)::int, $3, $5, $4::timestamptz
           FROM returned
           GROUP BY event_id, event_type, account_id, funding_id
         )
         SELECT COUNT(*)::int AS returned FROM returned`,
        [eventId, KEPT_FACT_OPERATOR_HOLD_REASON, action.by, action.at, action.reason],
      );
      return result.rows[0]?.returned ?? 0;
    },
    async hold(eventId, heldReason) {
      await db.query(
        `UPDATE settlement_wallet_funding_kept_facts SET held_reason = $2
         WHERE event_id = $1 AND held_reason IS NULL`,
        [eventId, heldReason],
      );
    },
    async remove(eventId, now) {
      await db.query(
        `WITH removed AS (
           DELETE FROM settlement_wallet_funding_kept_facts WHERE event_id = $1
           RETURNING event_id, event_type, account_id, funding_id, held_reason
         )
         INSERT INTO settlement_wallet_funding_kept_fact_actions (${KEPT_FACT_ACTION_COLUMNS})
         SELECT event_id, event_type, account_id, funding_id, 'applied', 1, NULL, $3, $2::timestamptz
         FROM removed WHERE held_reason = $4`,
        [eventId, now, KEPT_FACT_APPLIED_AFTER_SET_ASIDE_REASON, KEPT_FACT_OPERATOR_HOLD_REASON],
      );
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
 * it, are held for an operator instead, and the account's other fundings still apply. The same goes
 * for a funding with a fact an operator set aside (see `KEPT_FACT_OPERATOR_HOLD_REASON`).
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

/** Why a kept fact could not be applied, as text an operator reads beside the fact. */
function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function applyAccountFacts(
  wallets: WalletFundingSourcePort,
  kept: KeptWalletFundingFactStore,
  accountId: string,
  arriving: WalletFundingFact | null,
  tally: { applied: number; held: number },
  refundHold: WalletFundingRefundHoldReader | undefined,
  now: () => string,
): Promise<void> {
  const waiting = await kept.listForAccount(accountId);
  const heldFundings = new Map(
    (await kept.listHeldFundings(accountId)).map((held) => [held.fundingId, held.heldReason] as const),
  );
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
        if (!prepaidLots.some((lot) => lot.fundingId === fact.fundingId) && !heldFundings.has(fact.fundingId))
          heldFundings.set(fact.fundingId, KEPT_FACT_HOLD_REASON);
      }
    }
    for (const fact of waiting) {
      const heldReason = heldFundings.get(fact.fundingId);
      if (heldReason !== undefined) {
        await kept.hold(fact.eventId, heldReason);
        tally.held += 1;
        continue;
      }
      if ((await refundFailureGate(fact, refundHold)) === "hold") {
        await kept.hold(fact.eventId, REFUND_FAILURE_CONTRADICTED_HOLD_REASON);
        tally.held += 1;
        continue;
      }
      // From here until it is removed, or the time allowed has passed, the fact cannot be set aside.
      const begun = await kept.beginApplying(fact.eventId, now());
      // Another worker applied and removed it.
      if (begun.outcome === "gone") continue;
      if (begun.outcome === "held") {
        // An operator set it aside after it was listed: its funding's later facts are held with it.
        // A failure fact another worker held for a contradiction holds only itself.
        if (begun.heldReason !== REFUND_FAILURE_CONTRADICTED_HOLD_REASON)
          heldFundings.set(fact.fundingId, begun.heldReason);
        continue;
      }
      await applyWalletFundingFact(wallets, fact);
      await kept.remove(fact.eventId, now());
      tally.applied += 1;
    }
  } catch (error) {
    if (waiting.length === 0) throw error;
    throw new WaitingFactsFailed(error);
  }
  if (!arriving) return;
  const arrivingHeldReason = heldFundings.get(arriving.fundingId);
  if (arrivingHeldReason !== undefined) {
    await kept.keep(arriving, arrivingHeldReason);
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
 * `KeptWalletFundingFactStore`), and it never stops being tried unless an operator sets the fact
 * aside. Other accounts go on. Does nothing while Prepaid Balance is off.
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
      await applyAccountFacts(wallets, kept, accountId, null, tally, options.refundHold, now);
    } catch (error) {
      failed += 1;
      const reason = error instanceof WaitingFactsFailed ? error.reason : error;
      // Reported first, so the reason is known even when the wait cannot be recorded.
      options.onFailure?.(accountId, reason);
      try {
        await kept.recordFailure(accountId, now(), failureReason(reason));
      } catch (recordError) {
        // The account is tried again on the next pass without a wait. Other accounts go on.
        options.onFailure?.(accountId, recordError);
      }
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
        await applyAccountFacts(wallets, kept, fact.accountId, fact, { applied: 0, held: 0 }, options.refundHold, now);
      } catch (error) {
        if (!(error instanceof WaitingFactsFailed)) throw error;
        await kept.keep(fact);
        await kept.recordFailure(fact.accountId, now(), failureReason(error.reason));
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
  options: Readonly<{
    onFailure?: (accountId: string, error: unknown) => void;
    refundHold?: WalletFundingRefundHoldReader;
  }> = {},
) {
  return applyKeptWalletFundingFacts(wallets, createKeptWalletFundingFactStore(db), {
    limit: KEPT_ACCOUNTS_PER_START,
    ...(options.onFailure ? { onFailure: options.onFailure } : {}),
    ...(options.refundHold ? { refundHold: options.refundHold } : {}),
  });
}
