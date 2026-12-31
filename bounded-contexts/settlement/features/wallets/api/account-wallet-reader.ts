import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import { addSignedMoneyAmounts, compareMoneyAmounts, subtractMoneyAmounts } from "@chase-sets/primitives/money";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { readUnfinishedPayouts, type UnfinishedPayouts } from "../../payouts/read-model/unfinished-payouts";
import type { WalletLedgerEntry } from "../domain/domain";
import { hasKeptWalletFundingFacts } from "../read-model/queries";
import { createWalletRuntime, type WalletServices } from "./runtime";

/**
 * What an account's wallet holds, read from its own stream and not from the read model, so money
 * recorded a moment ago counts. `available` is below zero when the account owes money. `unfinished`
 * is true while a purchase, a refund to the card or a lost dispute has money set aside, while a
 * report about added money waits to be recorded, and while a failed payout's money is not back yet.
 * `payoutUnderWay` is true while a payout has left the balance and is not known to have arrived.
 */
export function createAccountWalletReader(
  wallets: Pick<WalletServices, "loadWalletState">,
  waitingFundingFacts: (accountId: string) => Promise<boolean>,
  unfinishedPayouts: (payoutIds: readonly string[]) => Promise<UnfinishedPayouts>,
) {
  return {
    async read(accountId: string) {
      // In this order: a waiting report is removed only once its money is on the stream, so one that is
      // no longer waiting here is on the stream read next. The other way round, or at once, both can miss it.
      const waiting = await waitingFundingFacts(accountId);
      const state = await wallets.loadWalletState(accountId as AccountId);
      // A payout's money leaves the balance on this stream, so one asked for a moment ago is here too.
      const payouts = await unfinishedPayouts(payoutsNotReturned(state.entries));
      return {
        currencyCode: state.currencyCode ?? "usd",
        available: state.availableBalanceAmount,
        pending: state.pendingBalanceAmount,
        prepaid: state.prepaidBalanceAmount,
        unfinished:
          waiting ||
          payouts.failed ||
          state.spendHolds.some((hold) => hold.status === "active") ||
          state.prepaidRefundReservations.some((reservation) => reservation.status === "active") ||
          state.prepaidDisputes.some((dispute) => dispute.status === "pending"),
        payoutUnderWay: payouts.underWay,
      };
    },
  };
}

/** The payouts whose money left the wallet and was not put back. */
function payoutsNotReturned(entries: readonly WalletLedgerEntry[]): string[] {
  const taken = new Map<string, string>();
  for (const entry of entries) {
    if (entry.payoutId === null) continue;
    const change = entry.direction === "debit" ? addSignedMoneyAmounts : subtractMoneyAmounts;
    taken.set(entry.payoutId, change(taken.get(entry.payoutId) ?? "0.00", entry.amount));
  }
  return [...taken].filter(([, amount]) => compareMoneyAmounts(amount, "0.00") > 0).map(([payoutId]) => payoutId);
}

/** The wallet Identity asks about before it closes an account, over Settlement's own wallet streams. */
export function createSettlementAccountWalletReader(pool: PgTransactionalPool) {
  return createAccountWalletReader(
    createWalletRuntime({
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: createPostgresProjectionStore({ db: pool }),
      db: pool,
    }),
    (accountId) => hasKeptWalletFundingFacts(pool, accountId),
    (payoutIds) => readUnfinishedPayouts(pool, payoutIds),
  );
}
