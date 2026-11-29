import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { GetProductRollupSeriesParams, ProductRollupSeriesPoint } from "../read-model/queries";
import type { ProductMarketStatsSnapshotResponse } from "./runtime";

export function createMarketRollupsClient(
  rollups: HonoClientResource,
  headers: HeadersInit | undefined,
  parseJsonResponse: <T>(response: Response) => Promise<T>,
) {
  return {
    async getProductRollupSeries(
      params: GetProductRollupSeriesParams,
    ): Promise<{ items: readonly ProductRollupSeriesPoint[] }> {
      return parseJsonResponse(
        await rollups[":catalogItemId"][":productId"].series.$get({
          param: { catalogItemId: params.catalogItemId, productId: params.productId },
          query: {
            from: params.from,
            to: params.to,
            currencyCode: params.currencyCode,
            ...(params.granularity ? { granularity: params.granularity } : {}),
          },
          header: headers,
        }),
      );
    },
    async getProductMarketStatsSnapshot(
      params: Readonly<{ catalogItemId: string; productId: string }>,
    ): Promise<ProductMarketStatsSnapshotResponse> {
      return parseJsonResponse(
        await rollups[":catalogItemId"][":productId"].stats.$get({
          param: { catalogItemId: params.catalogItemId, productId: params.productId },
          header: headers,
        }),
      );
    },
  };
}
