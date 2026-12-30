import { Hono } from "hono";
import { ZodError } from "zod";
import { t } from "@chase-sets/localization";
import type { MarketplaceApiEnv } from "../../../api";
import { buyerOfferPolicyRequestSchema } from "../domain/contracts";
import { BuyerOfferPolicyError } from "../domain/domain";
import type { BuyerOfferPolicyServices } from "./runtime";
import { MarketplaceAttemptError } from "../../mutation-recovery/api/attempt";
import { marketplaceReceiptResponse } from "../../mutation-recovery/api/receipt";
import { listingErrorResponse } from "../../listings/api/listing-errors";
import { parsePage } from "../../listings/api/page-query";
import { refuseOfferAccess } from "../../offers/api/access";

export function createBuyerOfferPolicyRoutes(services: BuyerOfferPolicyServices) {
  const app = new Hono<MarketplaceApiEnv>();
  app.use("*", async (c, next) => {
    const actor = c.get("actor");
    const context = c.get("context");
    if (!actor || !context) return c.json({ error: { code: "authentication_required" } }, 401);
    if (context.audit.forAccountId !== actor.accountId || context.audit.performedByUserId !== actor.userId) {
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    }
    const refused = refuseOfferAccess(c);
    if (refused) return refused;
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof MarketplaceAttemptError)
      return c.json({ error: { code: error.code } }, error.code === "invalid_attempt" ? 400 : 409);
    if (error instanceof BuyerOfferPolicyError) {
      if (error.code === "too_many_offers")
        return c.json(
          {
            error: {
              code: "validation_failed",
              message: t("marketplace.features.offerPolicy.api.route.tooManyOffers"),
            },
          },
          400,
        );
      return c.json(
        { error: { code: error.code } },
        error.code === "not_found" ? 404 : error.code === "enforcement_unavailable" ? 503 : 409,
      );
    }
    if (error instanceof ZodError || error instanceof SyntaxError)
      return c.json({ error: { code: "invalid_authority" } }, 400);
    throw error;
  });
  app.get("/", async (c) => {
    let limit: number;
    try {
      ({ limit } = parsePage(c, 100));
    } catch (error) {
      return listingErrorResponse(error, ["query-invalid"]);
    }
    return c.json(
      await services.list(c.get("actor")!.accountId, c.req.query("after") ?? "", limit, c.req.queries("offerId") ?? []),
    );
  });
  app.get("/:id", async (c) => c.json(await services.get(c.req.param("id"), c.get("actor")!.accountId)));
  app.post("/:id/commands", async (c) => {
    const request = buyerOfferPolicyRequestSchema.parse(await c.req.json());
    const result = await services.execute(c.req.param("id"), request, c.get("context")!);
    return marketplaceReceiptResponse(c.json(result), result);
  });
  return app;
}
