import { Hono } from "hono";
import type { ChannelsApiEnv } from "../../../api";
import { defaultEarningsPeriod, earningsPage, saleEarningsPermissions, type SaleEarningsServices } from "./runtime";
import { parseStampCost } from "./stamp-cost";

export function saleEarningsRoutes(earnings: SaleEarningsServices) {
  const app = new Hono<ChannelsApiEnv>();
  app.use("*", async (c, next) => {
    const { permissions } = c.get("actor");
    if (!saleEarningsPermissions.every((permission) => permissions.includes(permission)))
      return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
    c.header("Cache-Control", "no-store");
    return next();
  });
  app.get("/", async (c) => {
    const { accountId } = c.get("actor");
    const page = earningsPage(Number(c.req.query("days") ?? defaultEarningsPeriod), Number(c.req.query("offset") ?? 0));
    if (!page) return c.json({ error: { code: "invalid-input" } }, 400);
    return c.json(await earnings.read({ tenantId: c.get("context").tenantId, accountId, ...page }));
  });
  app.put("/stamp-cost", async (c) => {
    const actor = c.get("actor");
    const context = c.get("context");
    if (!actor.permissions.includes("channels.manage") || context.audit.forAccountId !== actor.accountId)
      return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
    const input: unknown = await c.req.json().catch(() => null);
    const amount = input && typeof input === "object" && "amount" in input ? parseStampCost(input.amount) : undefined;
    if (amount === undefined) return c.json({ error: { code: "invalid-input" } }, 400);
    await earnings.saveStampCost(context, amount);
    return c.json({ stampCost: amount === null ? null : (amount / 100).toFixed(2) });
  });
  return app;
}
