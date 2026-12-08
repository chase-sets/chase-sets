import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { authenticityFeePolicy } from "../../features/authenticity-fee/domain/policy";
import { checkoutProcessingFeePolicy } from "../../features/checkout-processing-fee/domain/policy";
import { marketplaceSalesFeeSchedulePolicy } from "../../features/marketplace-sales-fee/domain/policy";

// Account-targeted schedules and agreements stay on the dedicated `/terms` surface.
export function createCommercialTermsPolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "commercial-terms",
    db,
    definitions: [marketplaceSalesFeeSchedulePolicy, checkoutProcessingFeePolicy, authenticityFeePolicy],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
