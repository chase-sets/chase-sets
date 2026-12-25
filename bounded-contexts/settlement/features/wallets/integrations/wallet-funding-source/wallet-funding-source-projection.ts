import type { ChaseSetsEventPayloads } from "@chase-sets/event-core/public-event-payloads";
import { defineProjectorHandlers, type ProjectorHandlerMap } from "@chase-sets/event-core/projector";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { normalizeCurrencyCode } from "../../../../support/runtime-support/common";
import type { WalletServices } from "../../api/runtime";

/** The wallet writes this reaction drives. A port so it can be tested with a fake. */
export type WalletFundingSourcePort = Pick<
  WalletServices,
  "prepaidBalanceEnabled" | "creditPrepaidFunding" | "commitPrepaidRefund" | "recordPrepaidDisputeLost"
>;

type WalletFundingPayloads = Pick<
  ChaseSetsEventPayloads,
  "payments.wallet-funding-captured" | "payments.wallet-funding-refunded" | "payments.wallet-funding-dispute-recorded"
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
 * Facts that arrived while Prepaid Balance was turned off. They are kept in arrival order and
 * applied, oldest first, once it is turned on. A fact is removed only after it has been applied.
 */
export type KeptWalletFundingFactStore = Readonly<{
  keep(fact: WalletFundingFact): Promise<void>;
  listForAccount(accountId: string): Promise<readonly WalletFundingFact[]>;
  listOldest(limit: number): Promise<readonly WalletFundingFact[]>;
  remove(eventId: string): Promise<void>;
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

export function createKeptWalletFundingFactStore(db: PgQueryable): KeptWalletFundingFactStore {
  return {
    async keep(fact) {
      await db.query(
        `INSERT INTO settlement_wallet_funding_kept_facts (
           event_id, event_type, account_id, funding_id, event_data, event_context
         ) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb)
         ON CONFLICT (event_id) DO NOTHING`,
        [
          fact.eventId,
          fact.eventType,
          fact.accountId,
          fact.fundingId,
          JSON.stringify(fact.data),
          JSON.stringify(fact.context),
        ],
      );
    },
    async listForAccount(accountId) {
      const result = await db.query<KeptFactRow>(
        `SELECT ${KEPT_FACT} FROM settlement_wallet_funding_kept_facts
         WHERE account_id = $1 ORDER BY kept_sequence ASC`,
        [accountId],
      );
      return result.rows.map((row) => row.fact);
    },
    async listOldest(limit) {
      const result = await db.query<KeptFactRow>(
        `SELECT ${KEPT_FACT} FROM settlement_wallet_funding_kept_facts
         ORDER BY kept_sequence ASC LIMIT $1`,
        [limit],
      );
      return result.rows.map((row) => row.fact);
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

/** How many kept facts of other accounts one arriving fact also applies. */
const KEPT_FACTS_PER_ARRIVAL = 25;

/**
 * Applies facts kept while Prepaid Balance was off, oldest first, up to `limit`. A fact that cannot
 * be applied stays kept, and so does every later fact of the same account, so an account's facts
 * are never applied out of order. Does nothing while Prepaid Balance is off.
 *
 * It runs when a worker starts and after every arriving fact. Both are safe to repeat and to run
 * at the same time on two workers: the wallet decides each funding, refund and dispute once.
 */
export async function applyKeptWalletFundingFacts(
  wallets: WalletFundingSourcePort,
  kept: KeptWalletFundingFactStore,
  options: Readonly<{ limit: number }>,
): Promise<Readonly<{ applied: number; failed: number }>> {
  if (!wallets.prepaidBalanceEnabled()) return { applied: 0, failed: 0 };
  const stuckAccounts = new Set<string>();
  let applied = 0;
  let failed = 0;
  for (const fact of await kept.listOldest(options.limit)) {
    if (stuckAccounts.has(fact.accountId)) continue;
    try {
      await applyWalletFundingFact(wallets, fact);
      await kept.remove(fact.eventId);
      applied += 1;
    } catch {
      stuckAccounts.add(fact.accountId);
      failed += 1;
    }
  }
  return { applied, failed };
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
 * - dispute lost: records the disputed amount and the processor's dispute fee to be taken back.
 *   An opened or won dispute moves no money and is not kept.
 *
 * While Prepaid Balance is off (see `PREPAID_BALANCE_SETTING`) a fact writes nothing to any wallet:
 * it is kept in `settlement_wallet_funding_kept_facts` and the reaction moves on, so the group
 * stays converged. Once it is on, an arriving fact first applies the facts kept for its account, in
 * the order they arrived, and then a bounded number kept for other accounts.
 */
export function buildSettlementWalletFundingSourceHandlers(
  wallets: WalletFundingSourcePort,
  kept: KeptWalletFundingFactStore,
): ProjectorHandlerMap {
  const handle = async (fact: WalletFundingFact) => {
    if (!wallets.prepaidBalanceEnabled()) {
      await kept.keep(fact);
      return;
    }
    for (const earlier of await kept.listForAccount(fact.accountId)) {
      await applyWalletFundingFact(wallets, earlier);
      await kept.remove(earlier.eventId);
    }
    await applyWalletFundingFact(wallets, fact);
    await applyKeptWalletFundingFacts(wallets, kept, { limit: KEPT_FACTS_PER_ARRIVAL });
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
    "payments.wallet-funding-dispute-recorded": async (event) => {
      if (event.data.lifecycle !== "lost") return;
      await handle({ ...identity(event), eventType: "payments.wallet-funding-dispute-recorded", data: event.data });
    },
  });
}

/** Kept facts one worker start applies. More are applied as later facts arrive and at the next start. */
const KEPT_FACTS_PER_START = 500;

/**
 * Applies kept facts once, for a worker that starts with Prepaid Balance turned on. The setting is
 * changed by a deployment, which restarts every worker, so this is what picks up the captured
 * fundings that arrived while it was off.
 */
export function applyKeptWalletFundingFactsAtStart(wallets: WalletFundingSourcePort, db: PgQueryable) {
  return applyKeptWalletFundingFacts(wallets, createKeptWalletFundingFactStore(db), { limit: KEPT_FACTS_PER_START });
}
