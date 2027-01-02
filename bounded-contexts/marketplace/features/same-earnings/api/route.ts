import { Hono } from "hono";
import { z, ZodError } from "zod";
import type { MarketplaceApiEnv } from "../../../api";
import { defaultEarningsRequest, earningsRequestSchema, publishedFees } from "../domain/rules";
import { OrderSaleTermsUnavailableError, type SameEarningsServices } from "./runtime";

const previewSchema = earningsRequestSchema.extend({
  limit: z.number().int().min(1).max(200).default(50),
  offset: z.number().int().min(0).default(0),
});

/** Shows what every channel's price would be. Nothing here saves a rule or changes a price. */
export function createSameEarningsRoutes(services: SameEarningsServices) {
  const app = new Hono<MarketplaceApiEnv>();
  app.use("*", async (c, next) => {
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required", message: "authentication_required" } }, 401);
    if (!actor.permissions.includes("listings.view"))
      return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof ZodError || error instanceof SyntaxError)
      return c.json({ error: { code: "invalid-request", message: "invalid-request" } }, 400);
    if (error instanceof OrderSaleTermsUnavailableError)
      return c.json({ error: { code: "order-terms-unavailable", message: "order-terms-unavailable" } }, 503);
    throw error;
  });

  app.get("/", (c) => c.json({ defaults: defaultEarningsRequest, publishedFees }));
  app.post("/preview", async (c) => {
    const { limit, offset, ...request } = previewSchema.parse(await c.req.json());
    return c.json(await services.preview({ accountId: c.get("actor")!.accountId, request, limit, offset }));
  });
  return app;
}
