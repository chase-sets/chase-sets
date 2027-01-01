import type { PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { AccountId } from "@chase-sets/primitives/typed-ids";
import { createIdentityAccountCreatedAtReader } from "../read-model/account-created-at";
import { getAccount } from "../read-model/queries";
import { createIdentityPaymentsTermsAcceptanceResolver } from "../../consents/api/terms-acceptance-resolver";

export function createIdentityWalletFundingEligibilityResolver(
  pool: PgTransactionalPool,
  accountCreatedAt = createIdentityAccountCreatedAtReader(pool),
) {
  const terms = createIdentityPaymentsTermsAcceptanceResolver(pool);
  return {
    async resolve(accountId: AccountId) {
      const account = await getAccount(pool, accountId);
      const acceptance = await terms.resolvePaymentsTermsAcceptanceStatus({ accountId });
      return {
        goodStanding: account?.status === "active",
        // Payments gives a new account lower limits. Null counts as new there.
        accountCreatedAt: await accountCreatedAt(accountId),
        paymentsTerms:
          acceptance.evaluation === "not-active"
            ? ("not-active" as const)
            : acceptance.acceptance?.accepted === true
              ? ("accepted" as const)
              : ("unaccepted" as const),
      };
    },
  };
}
