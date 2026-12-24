import { Hono } from "hono";
import type { ChannelsApiEnv } from "../../../api";
import { defaultEarningsPeriod, earningsPeriods, maxEarningsOrders, type SaleEarningsServices } from "./runtime";

/** Costs and fees together show the seller's margins, so the reader must be allowed to see each part. */
export const saleEarningsPermissions = ["orders.view", "inventory.view", "payouts.view"] as const;

export function saleEarningsRoutes(earnings: SaleEarningsServices) {
  const app = new Hono<ChannelsApiEnv>();
  app.get("/", async (c) => {
    const { accountId, permissions } = c.get("actor");
    if (!saleEarningsPermissions.every((permission) => permissions.includes(permission)))
      return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
    c.header("Cache-Control", "no-store");
    const asked = c.req.query("days") ?? String(defaultEarningsPeriod);
    const days = earningsPeriods.find((period) => String(period) === asked);
    const offset = Number(c.req.query("offset") ?? 0);
    if (days === undefined || !Number.isSafeInteger(offset) || offset < 0 || offset > maxEarningsOrders)
      return c.json({ error: { code: "invalid-input" } }, 400);
    return c.json(await earnings.read({ tenantId: c.get("context").tenantId, accountId, days, offset }));
  });
  return app;
}
