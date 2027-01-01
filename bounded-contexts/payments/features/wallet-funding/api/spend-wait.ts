import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { fundingSpendableAt, longestSpendWaitMs, type WalletFundingAccountLimits } from "../domain/account-limits";
import { walletFundingStartTimes, type FundingStart } from "../read-model/queries";
import { walletFundingAccountLimitsPolicy } from "./account-limits-policy";

/** Identity's record of when an account was created, or null when it has none. */
export type AccountCreatedAtReader = (accountId: string) => Promise<string | null>;

export type PrepaidSpendWaitRequest = Readonly<{
  accountId: string;
  at: string;
  fundings: readonly Readonly<{ fundingId: string; capturedAt: string }>[];
}>;

/**
 * Tells Settlement when each captured funding can first be spent. Payments owns the rule, because the
 * wait depends on how the money was paid in; Settlement decides the spend.
 */
export function createFundingSpendWait(
  deps: Readonly<{
    resolveAccountLimits: () => Promise<WalletFundingAccountLimits>;
    accountCreatedAt: AccountCreatedAtReader;
    /** When each funding's payment was started, by funding ID. One that is left out waits as for a new account. */
    fundingsStartedAt: (fundingIds: readonly string[]) => Promise<ReadonlyMap<string, FundingStart>>;
  }>,
) {
  return {
    async spendableAt({ accountId, at, fundings }: PrepaidSpendWaitRequest): Promise<ReadonlyMap<string, string>> {
      const limits = await deps.resolveAccountLimits();
      const longest = longestSpendWaitMs(limits);
      const mayWait = fundings.filter(({ capturedAt }) => Date.parse(capturedAt) + longest > Date.parse(at));
      // Money older than the longest wait can be spent whatever the account's age, so nobody is asked.
      const [createdAt, startedAt] =
        mayWait.length > 0
          ? await Promise.all([
              deps.accountCreatedAt(accountId),
              deps.fundingsStartedAt(mayWait.map(({ fundingId }) => fundingId)),
            ])
          : [null, new Map<string, FundingStart>()];
      // Without a start neither the account age nor the method is known.
      const longestNew =
        limits.spendWaitHours["bank-account"].newAccount > limits.spendWaitHours.card.newAccount
          ? "bank-account"
          : "card";
      return new Map(
        fundings.map(({ fundingId, capturedAt }) => [
          fundingId,
          fundingSpendableAt(limits, createdAt, {
            startedAt: startedAt.get(fundingId)?.startedAt ?? null,
            capturedAt,
            method: startedAt.get(fundingId)?.method ?? longestNew,
          }),
        ]),
      );
    },
  };
}

/** The same over Payments' own stored policy, for the composition root to bind to Settlement. */
export function createPaymentsPrepaidSpendWait(pool: PgTransactionalPool, accountCreatedAt: AccountCreatedAtReader) {
  const policies = createPolicyRuntime({ eventStore: createPostgresEventStore({ pool }), db: pool });
  return createFundingSpendWait({
    resolveAccountLimits: async () => (await policies.resolvePolicy(walletFundingAccountLimitsPolicy)).value,
    accountCreatedAt,
    fundingsStartedAt: (fundingIds) => walletFundingStartTimes(pool, fundingIds),
  });
}
