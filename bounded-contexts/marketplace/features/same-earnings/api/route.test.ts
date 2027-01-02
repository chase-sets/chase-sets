import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import type { MarketplaceApiEnv } from "../../../api";
import { defaultEarningsRequest } from "../domain/rules";
import { createSameEarningsRoutes } from "./route";
import { createSameEarningsRuntime, type SameEarningsServices } from "./runtime";

function mounted(services: SameEarningsServices, permissions: readonly string[] | null = ["listings.view"]) {
  const app = new Hono<MarketplaceApiEnv>();
  app.use("*", async (c, next) => {
    if (permissions)
      c.set("actor", { accountId: "acc_seller", permissions } as unknown as MarketplaceApiEnv["Variables"]["actor"]);
    await next();
  });
  app.route("/", createSameEarningsRoutes(services));
  return (path: string, body?: unknown) =>
    app.request(path, body === undefined ? {} : { method: "POST", body: JSON.stringify(body) });
}

describe("the price preview's routes", () => {
  it("asks for the signed-in seller's own listings", async () => {
    const preview = vi.fn<SameEarningsServices["preview"]>(async () => ({ items: [] }) as never);
    const ask = mounted({ preview });
    expect((await ask("/preview", { ...defaultEarningsRequest, offset: 50 })).status).toBe(200);
    expect(preview).toHaveBeenCalledWith({
      accountId: "acc_seller",
      request: defaultEarningsRequest,
      limit: 50,
      offset: 50,
    });
    expect((await ask("/preview", { ...defaultEarningsRequest, accountId: "acc_other" })).status).toBe(400);
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it("offers its defaults as a request it accepts", async () => {
    const answer = (await (await mounted({ preview: vi.fn() })("/")).json()) as { defaults: unknown };
    expect(answer.defaults).toEqual(defaultEarningsRequest);
  });

  it("refuses without a session or the permission, and says so when Ordering is not here", async () => {
    const services = createSameEarningsRuntime({ db: { query: vi.fn() } });
    expect((await mounted(services, null)("/")).status).toBe(401);
    expect((await mounted(services, [])("/preview", defaultEarningsRequest)).status).toBe(403);
    expect((await mounted(services)("/preview", defaultEarningsRequest)).status).toBe(503);
  });
});
