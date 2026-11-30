import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { settlementPayoutBoundsPolicy, settlementPayoutFeePolicy } from "../../features/payouts/domain/payout-policy";
import { accountLinkageFlagPolicy } from "../../features/wallets/domain/account-linkage-policy";
import { settlementClearancePolicy } from "../../features/wallets/domain/clearance-policy";
import { stagingProofCreditPolicy } from "../../features/wallets/domain/staging-proof-credit";
import { walletAdjustmentControlsPolicy } from "../../features/wallets/domain/wallet-adjustment-controls-policy";
import { walletAdjustmentLimitsPolicy } from "../../features/wallets/domain/wallet-adjustment-limits-policy";

export function createSettlementPolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "settlement",
    db,
    definitions: [
      settlementClearancePolicy,
      stagingProofCreditPolicy,
      settlementPayoutBoundsPolicy,
      settlementPayoutFeePolicy,
      walletAdjustmentLimitsPolicy,
      walletAdjustmentControlsPolicy,
      accountLinkageFlagPolicy,
    ],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
