import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelsApiEnv } from "../../../api";
import { marketCoverageRoutes } from "../api/market-coverage";

describe("seller market coverage", () => {
  const query = vi.fn();
  const app = new Hono<ChannelsApiEnv>();
  app.use("*", async (c, next) => {
    c.set("actor", {
      accountId: "seller",
      permissions: c.req.header("access") ? ["channels.view", "inventory.view"] : ["channels.view"],
    });
    await next();
  });
  app.route("/connections", marketCoverageRoutes({ query } as PgQueryable));
  const read = () => app.request("/connections/own/market-coverage", { headers: { access: "yes" } });
  it("does not expose stock counts to a channels-only reader", async () => {
    query.mockClear();
    expect((await app.request("/connections/own/market-coverage")).status).toBe(403);
    expect(query).not.toHaveBeenCalled();
  });
  it("does not cache account counts or turn an unknown connection into zero products", async () => {
    query.mockResolvedValueOnce({ rows: [] });
    expect((await read()).status).toBe(404);
    query.mockResolvedValueOnce({ rows: [{ total: 6, fresh: 0, unmatched: 2, latest: null }] });
    const result = await read();
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual({
      total: 6,
      fresh: 0,
      notChecked: 4,
      unmatched: 2,
      latestMinutes: null,
      windowHours: 24,
    });
    expect(query).toHaveBeenLastCalledWith(expect.any(String), ["seller", "own", expect.any(Date), expect.any(Date)]);
  });
});
