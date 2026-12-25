import { Hono } from "hono";
import type { ChannelsApiEnv } from "../../../api";
import { defaultEarningsPeriod, earningsPage, saleEarningsPermissions, type SaleEarningsServices } from "./runtime";

export function saleEarningsRoutes(earnings: SaleEarningsServices) {
  const app = new Hono<ChannelsApiEnv>();
  app.get("/", async (c) => {
    const { accountId, permissions } = c.get("actor");
    if (!saleEarningsPermissions.every((permission) => permissions.includes(permission)))
      return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
    c.header("Cache-Control", "no-store");
    const page = earningsPage(Number(c.req.query("days") ?? defaultEarningsPeriod), Number(c.req.query("offset") ?? 0));
    if (!page) return c.json({ error: { code: "invalid-input" } }, 400);
    return c.json(await earnings.read({ tenantId: c.get("context").tenantId, accountId, ...page }));
  });
  return app;
}
