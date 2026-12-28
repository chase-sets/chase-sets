import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { hasKeptWalletFundingFacts } from "../read-model/queries";
import { createWalletRuntime, type WalletServices } from "./runtime";

/**
 * What an account's wallet holds, read from its own stream and not from the read model, so money
 * recorded a moment ago counts. `available` is below zero when the account owes money. `unfinished`
 * is true while a purchase, a refund to the card or a lost dispute has money set aside, and while a
 * report about added money waits to be recorded.
 */
export function createAccountWalletReader(
  wallets: Pick<WalletServices, "loadWalletState">,
  waitingFundingFacts: (accountId: string) => Promise<boolean>,
) {
  return {
    async read(accountId: string) {
      const [state, waiting] = await Promise.all([
        wallets.loadWalletState(accountId as AccountId),
        waitingFundingFacts(accountId),
      ]);
      return {
        currencyCode: state.currencyCode ?? "usd",
        available: state.availableBalanceAmount,
        pending: state.pendingBalanceAmount,
        prepaid: state.prepaidBalanceAmount,
        unfinished:
          waiting ||
          state.spendHolds.some((hold) => hold.status === "active") ||
          state.prepaidRefundReservations.some((reservation) => reservation.status === "active") ||
          state.prepaidDisputes.some((dispute) => dispute.status === "pending"),
      };
    },
  };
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
  );
}
