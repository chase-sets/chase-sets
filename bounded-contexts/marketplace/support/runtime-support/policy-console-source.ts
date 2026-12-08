import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { marketplaceListingBulkPriceUpdatePolicy } from "../../features/listings/domain/bulk-price-update-policy";
import { marketplaceListingGatePolicy } from "../../features/listings/domain/listing-gate-policy";
import { marketplaceOfferPaymentConsentPolicy } from "../../features/offer-payment-consent/domain/policy";
import { marketplaceListingReportAutoUnlistPolicy } from "../../features/reports/domain/listing-report-auto-unlist-policy";
import { marketplaceSellerBehavioralMetricsPolicy } from "../../features/seller-metrics/domain/behavioral-metrics-policy";

export function createMarketplacePolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "marketplace",
    db,
    definitions: [
      marketplaceListingGatePolicy,
      marketplaceOfferPaymentConsentPolicy,
      marketplaceSellerBehavioralMetricsPolicy,
      marketplaceListingBulkPriceUpdatePolicy,
      marketplaceListingReportAutoUnlistPolicy,
    ],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
