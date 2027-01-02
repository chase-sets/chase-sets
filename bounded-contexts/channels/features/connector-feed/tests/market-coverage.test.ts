import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { ChannelsApiEnv } from "../../../api";
import { marketCoverageRoutes } from "../api/market-coverage";

describe("seller market coverage", () => {
  const readMarketCoverage = vi.fn();
  const app = new Hono<ChannelsApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      accountId: "seller",
      permissions: c.req.header("access") ? ["channels.view", "inventory.view"] : ["channels.view"],
    });
    await next();
  });
  app.route("/connections", marketCoverageRoutes({ readMarketCoverage }));
  const read = () => app.request("/connections/own/market-coverage", { headers: { access: "yes" } });
  it("does not expose stock counts to a channels-only reader", async () => {
    readMarketCoverage.mockClear();
    expect((await app.request("/connections/own/market-coverage")).status).toBe(403);
    expect(readMarketCoverage).not.toHaveBeenCalled();
  });
  it("does not cache account counts or turn an unknown connection into zero products", async () => {
    readMarketCoverage.mockResolvedValueOnce(null);
    expect((await read()).status).toBe(404);
    const counted = { total: 6, fresh: 0, notChecked: 4, unmatched: 2, latestMinutes: null, windowHours: 24 };
    readMarketCoverage.mockResolvedValueOnce(counted);
    const result = await read();
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual(counted);
    expect(readMarketCoverage).toHaveBeenLastCalledWith("seller", "own", expect.any(Date));
  });
});
