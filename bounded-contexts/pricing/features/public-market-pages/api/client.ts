import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { PublicMarketPageData, PublicMarketPageSitemapEntry } from "../read-model/queries";

export function createPublicMarketPagesClient(
  pages: HonoClientResource,
  headers: HeadersInit | undefined,
  parseJsonResponse: <T>(response: Response) => Promise<T>,
) {
  return {
    /** Public, unauthenticated -- returns null on 404 rather than throwing. */
    async getPublicMarketPage(slug: string): Promise<PublicMarketPageData | null> {
      const response = await pages[":slug"].$get({
        param: { slug },
        header: headers,
      });
      if (response.status === 404) {
        return null;
      }
      return parseJsonResponse(response);
    },
    async listPublicMarketPageSlugs(limit?: number): Promise<{ items: readonly PublicMarketPageSitemapEntry[] }> {
      return parseJsonResponse(
        await pages.$get({
          query: limit ? { limit: String(limit) } : {},
          header: headers,
        }),
      );
    },
  };
}
