import {
  createPostgresEventStore,
  createPostgresProjectionStore,
  type PgTransactionalPool,
} from "@chase-sets/event-core-postgres";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { addMoney } from "../../../support/runtime-support/common";
import { prepaidLotRemainingAmount } from "../domain/prepaid";
import { createWalletRuntime, type WalletServices, type WalletSpendableBalance } from "./runtime";

/**
 * Payments' answer to when each captured funding can first be spent, by funding ID. Payments owns the
 * rule; the Wallet decides every spend with the answer. A funding that is not in the answer waits.
 */
export type PrepaidSpendWaitPort = Readonly<{
  spendableAt(
    request: Readonly<{
      accountId: string;
      at: string;
      fundings: readonly Readonly<{ fundingId: string; capturedAt: string }>[];
    }>,
  ): Promise<ReadonlyMap<string, string>>;
}>;

/**
 * The waiting part of a wallet answer. A wallet that holds added money always has it, empty while
 * nothing waits, so a reader can tell that from an answer that does not say. Null, for a wallet
 * without added money, leaves it out.
 */
export function waitingBalanceFields(waiting: WalletSpendableBalance["waiting"] | null) {
  if (waiting === null) return {};
  return {
    prepaid_waiting_amount: waiting.reduce((total, { amount }) => addMoney(total, amount), "0.00"),
    prepaid_waiting: waiting.map(({ fundingId, amount, spendableAt }) => ({
      funding_id: fundingId,
      amount,
      available_at: spendableAt,
    })),
  };
}

/**
 * What is left of every funding the Wallet was credited with, one with nothing left included. Payments
 * asks it before it takes more money. The shape matches Payments' `prepaidHoldings` host port.
 */
export function createPrepaidHoldingsReader(wallets: Pick<WalletServices, "loadWalletState">) {
  return {
    async read(accountId: string) {
      const state = await wallets.loadWalletState(accountId as AccountId);
      return state.prepaidLots.map((lot) => ({
        fundingId: lot.fundingId,
        remainingAmount: prepaidLotRemainingAmount(lot),
      }));
    },
  };
}

/** The same over Settlement's own wallet streams, for the composition root to bind to Payments. */
export function createSettlementPrepaidHoldingsReader(pool: PgTransactionalPool) {
  return createPrepaidHoldingsReader(
    createWalletRuntime({
      eventStore: createPostgresEventStore({ pool }),
      checkpointStore: createPostgresProjectionStore({ db: pool }),
      db: pool,
    }),
  );
}
