import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { bulkRepriceIngestionPolicy } from "../../features/bulk-reprice-ingestion/domain/policy";
import { economicsPolicy } from "../../features/economics/domain/policy";
import { forecastLedgerPolicy } from "../../features/forecast-ledger/domain/policy";
import { demandCurvePolicy } from "../../features/market-estimates/domain/demand-curve-policy";
import { marketEstimatePolicy } from "../../features/market-estimates/domain/estimate-policy";
import { marketAnalyticsDisplayPolicy } from "../../features/market-rollups/domain/display-policy";
import { marketStatHygienePolicy } from "../../features/market-trades/domain/stat-hygiene-policy";
import { priceSignalPolicy } from "../../features/price-signals/domain/price-signal-policy";
import { providerObservationPolicy } from "../../features/price-signals/domain/provider-observation-policy";
import { repricingManagementPolicy } from "../../features/repricing-engine/domain/management-policy";
import { repricingEnginePolicy } from "../../features/repricing-engine/domain/policy";

export function createPricingPolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "pricing",
    db,
    definitions: [
      marketStatHygienePolicy,
      marketAnalyticsDisplayPolicy,
      marketEstimatePolicy,
      demandCurvePolicy,
      economicsPolicy,
      priceSignalPolicy,
      providerObservationPolicy,
      repricingEnginePolicy,
      repricingManagementPolicy,
      forecastLedgerPolicy,
      bulkRepriceIngestionPolicy,
    ],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
