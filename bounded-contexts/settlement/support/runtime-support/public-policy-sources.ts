import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createFreshPolicyWindowSource } from "@chase-sets/platform-policy/resolver";
import { settlementPayoutBoundsPolicy, settlementPayoutFeePolicy } from "../../features/payouts/domain/payout-policy";
import { settlementClearancePolicy } from "../../features/wallets/domain/clearance-policy";

export function createSettlementPublicPolicySources(db?: PgQueryable) {
  if (!db) return [];
  return [
    createFreshPolicyWindowSource(db, settlementClearancePolicy),
    createFreshPolicyWindowSource(db, settlementPayoutBoundsPolicy),
    createFreshPolicyWindowSource(db, settlementPayoutFeePolicy),
  ];
}
