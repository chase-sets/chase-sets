import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { ListResponse } from "@chase-sets/http/responses";
import type { AccountRecommendationListItem } from "../read-model/queries";
import type { PricingRecommendationApprovedPrice, PricingRecommendationJobStatus } from "./runtime";

export function createRecommendationsClient(
  account: HonoClientResource,
  headers: HeadersInit | undefined,
  parseJsonResponse: <T>(response: Response) => Promise<T>,
) {
  return {
    async listAccountRecommendations(query = ""): Promise<ListResponse<AccountRecommendationListItem>> {
      return parseJsonResponse(
        await account.recommendations.$get({
          query: Object.fromEntries(new URLSearchParams(query)),
          header: headers,
        }),
      );
    },
    async getAccountRecommendation(id: string): Promise<AccountRecommendationListItem> {
      return parseJsonResponse(
        await account.recommendations[":id"].$get({
          param: { id },
          header: headers,
        }),
      );
    },
    async getRecommendationJob(jobId: string): Promise<PricingRecommendationJobStatus> {
      return parseJsonResponse(
        await account["recommendation-jobs"][":jobId"].$get({
          param: { jobId },
          header: headers,
        }),
      );
    },
    async refreshRecommendations(): Promise<PricingRecommendationJobStatus> {
      return parseJsonResponse(
        await account.recommendations.refresh.$post({
          json: {},
          header: headers,
        }),
      );
    },
    /** Applies the recommendations at the prices the seller was shown, and at no other. */
    async applyRecommendations(
      approvedPrices: readonly PricingRecommendationApprovedPrice[],
    ): Promise<PricingRecommendationJobStatus> {
      return parseJsonResponse(
        await account.recommendations.apply.$post({
          json: { recommendationIds: approvedPrices.map(({ recommendationId }) => recommendationId), approvedPrices },
          header: headers,
        }),
      );
    },
    async dismissRecommendations(recommendationIds: readonly string[]): Promise<PricingRecommendationJobStatus> {
      return parseJsonResponse(
        await account.recommendations.dismiss.$post({
          json: { recommendationIds },
          header: headers,
        }),
      );
    },
  };
}
