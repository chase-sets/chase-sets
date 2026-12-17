import { Hono } from "hono";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelsApiEnv } from "../../../api";
import { readMarketCoverage } from "../read-model/market-coverage";

export function marketCoverageRoutes(db: PgQueryable) {
  const app = new Hono<ChannelsApiEnv>();
  app.get("/:id/market-coverage", async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = c.get("actor");
    if (!actor.permissions.includes("inventory.view"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const coverage = await readMarketCoverage(db, actor.accountId, c.req.param("id"), new Date());
    return coverage ? c.json(coverage) : c.json({ error: { code: "connection-not-found" } }, 404);
  });
  return app;
}
