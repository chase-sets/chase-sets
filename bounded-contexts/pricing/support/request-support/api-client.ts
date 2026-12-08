import { hc } from "hono/client";
import { honoClientResource } from "@chase-sets/http/hono-client";
import { createForwardedAuthFetch, resolveRequestApiBaseUrl } from "@chase-sets/platform-runtime/http";
import type { buildPricingApi } from "../../api";
import { createBulkRepriceClient } from "../../features/bulk-reprice-ingestion/api/client";
import { createMarketRollupsClient } from "../../features/market-rollups/api/client";
import { createPricingHealthClient } from "../../features/pricing-health/api/client";
import { createPublicMarketPagesClient } from "../../features/public-market-pages/api/client";
import { createRecommendationsClient } from "../../features/recommendations/api/client";
import { createRepricingEngineClient } from "../../features/repricing-engine/api/client";
import { createRepricingPoliciesClient } from "../../features/repricing-policies/api/client";
import { parseConfigurationResponse } from "../../features/repricing-policies/api/configuration-response";
import { parseJsonResponse, PricingApiError } from "./transport";

export { PricingApiError } from "./transport";
export { pricingValidationMessages } from "../../features/repricing-policies/api/configuration-response";
export type { RepricingPolicyListItem, RepricingBudget } from "../../features/repricing-policies/api/client";
export type { RepricingPolicyState } from "../../features/repricing-policies/domain/domain";
export type { RepricingHaltState } from "../../features/repricing-policies/domain/halt";
export type {
  RepricingConfigurationReceipt,
  RepricingPolicyReceipt,
  RepricingHaltReceipt,
} from "../../features/repricing-policies/domain/configuration-receipt";
export type { RepricingDryRun } from "../../features/repricing-engine/api/dry-run";
export type { RepricingActivityFilter } from "../../features/repricing-engine/api/activity";
export type { RepricingActivityPage, RepricingActivityQuery } from "../../features/repricing-engine/api/client";

export type { AccountRecommendationListItem } from "../../features/recommendations/read-model/queries";
export type {
  GetProductRollupSeriesParams,
  MarketStateSnapshotPoint,
  ProductMarketAggregate,
  ProductRollupSeriesPoint,
  RollupGranularity,
} from "../../features/market-rollups/read-model/queries";
export type { ProductMarketStatsSnapshotResponse } from "../../features/market-rollups/api/runtime";
export type {
  PublicMarketPageData,
  PublicMarketPageSitemapEntry,
} from "../../features/public-market-pages/read-model/queries";

type PricingApiApp = ReturnType<typeof buildPricingApi>;

export interface PricingApiClientOptions {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
  headers?: HeadersInit | (() => HeadersInit);
  credentials?: RequestCredentials;
}

function resolveHeaders(headers?: HeadersInit | (() => HeadersInit)) {
  return typeof headers === "function" ? headers() : headers;
}

export function createPricingApiClient({
  baseUrl = "/api/marketplace",
  fetch = globalThis.fetch,
  headers: initialHeaders,
  credentials = "include",
}: PricingApiClientOptions = {}) {
  const configuredFetch: typeof globalThis.fetch = (input, init = {}) =>
    fetch(input, {
      ...init,
      credentials: init.credentials ?? credentials,
    });
  const client = honoClientResource(
    hc<PricingApiApp>(baseUrl, {
      fetch: configuredFetch,
    }),
  );
  const headers = resolveHeaders(initialHeaders);
  const policies = client.account["repricing-policies"];

  return {
    ...createPricingHealthClient(
      client.account["pricing-health"],
      headers,
      parseJsonResponse,
      parseConfigurationResponse,
      PricingApiError,
    ),
    ...createRecommendationsClient(client.account, headers, parseJsonResponse),
    ...createMarketRollupsClient(client["market-rollups"], headers, parseJsonResponse),
    ...createPublicMarketPagesClient(client.public["market-pages"], headers, parseJsonResponse),
    ...createBulkRepriceClient(client.account["bulk-reprice"], headers),
    ...createRepricingPoliciesClient(policies, headers),
    ...createRepricingEngineClient(policies, headers),
  };
}

export const pricingApi = createPricingApiClient();

export function createPricingRequestApiClient(request: Request) {
  return createPricingApiClient({
    baseUrl: resolveRequestApiBaseUrl(request, "/api/marketplace"),
    fetch: createForwardedAuthFetch(request, globalThis.fetch, { readTargetContextName: "pricing" }),
  });
}
