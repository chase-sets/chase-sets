import { Hono } from "hono";
import type { MarketplaceApiEnv } from "../../../api";
import { marketplaceMutationKindSchema, marketplaceRecoveryTargetKind, recoveryHashSchema } from "../domain/contracts";
import { refuseOfferAttemptAccess } from "../../offers/api/access";
import type { createMarketplaceMutationLookup } from "./lookup";
import { marketplaceReceiptResponse } from "./receipt";

export function createMarketplaceMutationRecoveryRoutes(lookup: ReturnType<typeof createMarketplaceMutationLookup>) {
  const app = new Hono<MarketplaceApiEnv>();
  app.get("/mutation-attempts/:attemptId", async (c) => {
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required" } }, 401);
    const kind = marketplaceMutationKindSchema.safeParse(c.req.query("kind"));
    const refused = kind.success ? refuseOfferAttemptAccess(c, kind.data) : null;
    if (refused) return refused;
    const hash = recoveryHashSchema.safeParse(c.req.query("requestHash"));
    const target = c.req.query("target") ?? "";
    if (kind.success && kind.data === "offer-payment-authorization.command" && target && target !== actor.accountId)
      return c.json({ error: { code: "not_found" } }, 404);
    // Only a Listing's create can ask for its own id, and a caller that did has to name it here too.
    const listingId = kind.data === "listing.create" ? c.req.query("listingId")?.trim() || null : null;
    if (!kind.success || !hash.success || !target || target.length > 1024 || (listingId?.length ?? 0) > 1024)
      return c.json({ error: { code: "invalid_attempt" } }, 400);
    try {
      const result = await lookup({
        attemptId: c.req.param("attemptId"),
        accountId: actor.accountId,
        mutationKind: kind.data,
        requestHash: hash.data,
        ...(listingId ? { listingId } : {}),
        // A seller-account attempt targets the signed-in account; a supplied target never acts for another.
        target:
          marketplaceRecoveryTargetKind(kind.data) === "seller"
            ? { kind: "seller", id: actor.accountId }
            : { kind: marketplaceRecoveryTargetKind(kind.data), id: target },
      });
      return marketplaceReceiptResponse(c.json(result), result);
    } catch {
      return c.json({ error: { code: "invalid_attempt" } }, 400);
    }
  });
  return app;
}
