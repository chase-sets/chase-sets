import { describe, expect, it, vi } from "vitest";
import { getResponseMetadata } from "@chase-sets/http/responses";
import {
  createPricingApiClient,
  createPricingRequestApiClient,
  PricingApiError,
  type ProductMarketStatsSnapshotResponse,
} from "../../../support/request-support/api-client";

const product = { catalogItemId: "cat_1", productId: "prod_1" };
const range = { ...product, from: "2026-06-01", to: "2026-07-01", currencyCode: "USD" };
const consistencyHeaders = { "Chase-Sets-Consistency": "eventual" };
const pricingBase = "https://pricing.test/api/marketplace";

describe("Pricing market-rollups client", () => {
  it("sends the series query with or without granularity and preserves configured transport and metadata", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json({ items: [] }, { headers: consistencyHeaders }),
    );
    const api = createPricingApiClient({
      baseUrl: pricingBase,
      fetch,
      headers: () => ({ "X-Synthetic-Header": "rollups" }),
      credentials: "omit",
    });

    for (const granularity of [undefined, "weekly"] as const) {
      const series = await api.getProductRollupSeries(granularity ? { ...range, granularity } : range);
      expect(series).toEqual({ items: [] });
      expect(getResponseMetadata(series)?.consistency?.mode).toBe("eventual");
      const [url, init] = fetch.mock.calls.at(-1)!;
      expect(String(url)).toBe(
        `${pricingBase}/market-rollups/cat_1/prod_1/series?from=2026-06-01&to=2026-07-01&currencyCode=USD${granularity ? "&granularity=weekly" : ""}`,
      );
      expect(init).toMatchObject({ method: "GET", credentials: "omit" });
      expect(new Headers(init?.headers).get("X-Synthetic-Header")).toBe("rollups");
    }
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("loads stats through the request client with forwarded auth and default credentials", async () => {
    const body = {
      aggregates: [],
      marketState: null,
      statHygiene: { minimumTradeSample: 3 },
      displayPolicy: { showVerifiedMarkers: true },
    } satisfies ProductMarketStatsSnapshotResponse;
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { headers: consistencyHeaders }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("CHASE_SETS_INTERNAL_API_ORIGIN", "https://pricing.test");
    try {
      const api = createPricingRequestApiClient(
        new Request("https://market.test/items/cat_1", {
          headers: { Cookie: "session=synthetic", Authorization: "Bearer synthetic" },
        }),
      );
      const snapshot = await api.getProductMarketStatsSnapshot(product);
      expect(snapshot).toEqual(body);
      expect(getResponseMetadata(snapshot)?.consistency?.mode).toBe("eventual");
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0]!;
      expect(String(url)).toBe(`${pricingBase}/market-rollups/cat_1/prod_1/stats`);
      expect(init).toMatchObject({ method: "GET", credentials: "include" });
      const headers = new Headers(init?.headers);
      expect(headers.get("Cookie")).toBe("session=synthetic");
      expect(headers.get("Authorization")).toBe("Bearer synthetic");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("uses the same PricingApiError for JSON and non-JSON failures", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const api = createPricingApiClient({ baseUrl: pricingBase, fetch });
    const body = { error: { code: "invalid_request", message: "Invalid range." } };
    fetch.mockResolvedValueOnce(Response.json(body, { status: 400 }));
    const series = api.getProductRollupSeries(range);
    await expect(series).rejects.toBeInstanceOf(PricingApiError);
    await expect(series).rejects.toMatchObject({ status: 400, message: "Invalid range.", body });

    fetch.mockResolvedValueOnce(new Response("Unavailable", { status: 503 }));
    const snapshot = api.getProductMarketStatsSnapshot(product);
    await expect(snapshot).rejects.toBeInstanceOf(PricingApiError);
    await expect(snapshot).rejects.toMatchObject({ status: 503, message: "API error 503", body: null });
  });
});
