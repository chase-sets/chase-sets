import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { cardAuthenticationPolicy } from "../../features/payments/domain/card-authentication-policy";
import { walletFundingAccountLimitsPolicy } from "../../features/wallet-funding/api/account-limits-policy";
import { walletFundingLimitsPolicy } from "../../features/wallet-funding/api/limits-policy";

export function createPaymentsPolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "payments",
    db,
    definitions: [walletFundingLimitsPolicy, walletFundingAccountLimitsPolicy, cardAuthenticationPolicy],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
