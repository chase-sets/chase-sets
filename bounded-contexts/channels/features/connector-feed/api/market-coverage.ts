import { Hono } from "hono";
import type { ChannelsApiEnv } from "../../../api";
import type { ConnectorTransportServices } from "./transport";

export function marketCoverageRoutes(services: Pick<ConnectorTransportServices, "readMarketCoverage">) {
  const app = new Hono<ChannelsApiEnv>();
  app.get("/:id/market-coverage", async (c) => {
    c.header("Cache-Control", "no-store");
    const actor = c.get("actor");
    if (!actor.permissions.includes("inventory.view"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    const coverage = await services.readMarketCoverage(actor.accountId, c.req.param("id"), new Date());
    return coverage ? c.json(coverage) : c.json({ error: { code: "connection-not-found" } }, 404);
  });
  return app;
}
