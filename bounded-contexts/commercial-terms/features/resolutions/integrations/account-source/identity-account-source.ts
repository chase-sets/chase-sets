import type { CommercialAccountType } from "../../../../support/runtime-support/common";
import type { CommercialTermsAccountSource } from "../../read-model/resolve";

type IdentityAccount = Readonly<{
  id: string | null;
  accountType: CommercialAccountType | null;
  status: string;
  foundersWindow?: Readonly<{ startedAt?: string | null; endsAt?: string | null }> | null;
}>;

type IdentityAccountReader = Readonly<{
  getAccountState: (accountId: string) => Promise<IdentityAccount | null>;
}>;

export function createIdentityCommercialTermsAccountSource(
  getIdentityAccounts: () => IdentityAccountReader | undefined,
): CommercialTermsAccountSource {
  return {
    getAccount: async (accountId) => {
      const account = await getIdentityAccounts()?.getAccountState(accountId);
      if (!account?.id || !account.accountType) {
        return null;
      }

      return {
        account_id: String(account.id),
        account_type: account.accountType,
        status: account.status,
        founders_window_started_at: account.foundersWindow?.startedAt ?? null,
        founders_window_ends_at: account.foundersWindow?.endsAt ?? null,
      };
    },
  };
}
