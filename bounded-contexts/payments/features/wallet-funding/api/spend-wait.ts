import { createPostgresEventStore, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { createPolicyRuntime } from "@chase-sets/platform-policy/runtime";
import { fundingSpendableAt, longestSpendWaitMs, type WalletFundingAccountLimits } from "../domain/account-limits";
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
  }>,
) {
  return {
    async spendableAt({ accountId, at, fundings }: PrepaidSpendWaitRequest): Promise<ReadonlyMap<string, string>> {
      const limits = await deps.resolveAccountLimits();
      const longest = longestSpendWaitMs(limits);
      const mayWait = fundings.some(({ capturedAt }) => Date.parse(capturedAt) + longest > Date.parse(at));
      // Money older than the longest wait can be spent whatever the account's age, so Identity is not asked.
      const createdAt = mayWait ? await deps.accountCreatedAt(accountId) : null;
      return new Map(
        fundings.map(({ fundingId, capturedAt }) => [
          fundingId,
          fundingSpendableAt(limits, createdAt, { capturedAt, method: "card" }),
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
  });
}
