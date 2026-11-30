import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createFreshPolicyWindowSource } from "@chase-sets/platform-policy/resolver";
import { checkoutProcessingFeePolicy } from "../../features/checkout-processing-fee/domain/policy";
import { marketplaceSalesFeeSchedulePolicy } from "../../features/marketplace-sales-fee/domain/policy";

export function createCommercialTermsPublicPolicySources(db?: PgQueryable) {
  if (!db) return [];
  return [
    createFreshPolicyWindowSource(db, marketplaceSalesFeeSchedulePolicy),
    createFreshPolicyWindowSource(db, checkoutProcessingFeePolicy),
  ];
}
