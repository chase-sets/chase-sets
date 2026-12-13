import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createIdentityCommercialTermsAccountSource } from "../../features/resolutions/integrations/account-source/identity-account-source";
import { createCommercialTermsResolver } from "../../features/resolutions/read-model/resolve";

export function createCommercialTermsHostResolver(
  db: PgQueryable | undefined,
  hasCheckoutPool: boolean,
  getIdentityAccounts: Parameters<typeof createIdentityCommercialTermsAccountSource>[0],
) {
  if (db) {
    return createCommercialTermsResolver({
      db,
      accountSource: createIdentityCommercialTermsAccountSource(getIdentityAccounts),
    });
  }
  if (hasCheckoutPool) {
    throw new Error("Checkout requires a Commercial Terms resolver backed by the Commercial Terms database.");
  }
  return undefined;
}
