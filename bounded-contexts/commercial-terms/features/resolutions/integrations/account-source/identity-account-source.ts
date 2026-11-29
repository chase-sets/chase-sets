import type { IdentityServices } from "@chase-sets/identity/server";
import type { CommercialTermsAccountSource } from "../../read-model/resolve";

type ReadIdentityAccount = IdentityServices["accounts"]["getAccountState"];
type IdentityAccountState = NonNullable<Awaited<ReturnType<ReadIdentityAccount>>>;
type FoundersWindow = NonNullable<IdentityAccountState["foundersWindow"]>;

type IdentityAccount = Pick<IdentityAccountState, "id" | "accountType" | "status"> &
  Readonly<{
    foundersWindow?: Readonly<{
      startedAt?: FoundersWindow["startedAt"] | null;
      endsAt?: FoundersWindow["endsAt"] | null;
    }> | null;
  }>;

type IdentityAccountReader = Readonly<{
  getAccountState: (...args: Parameters<ReadIdentityAccount>) => Promise<IdentityAccount | null>;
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
