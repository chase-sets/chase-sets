import { Hono } from "hono";
import type { CatalogAuthoringEnv } from "../../../../support/authoring-support/api";
import { requireCatalogIntegrationControlPlanePermission } from "../admin/admin-control-plane-rbac";
import type {
  CatalogScopePromotionResponse,
  CatalogScopePromotionServices,
} from "../source-observation-runtime-contracts";

export function scopePromotionRoutes(services: CatalogScopePromotionServices) {
  const app = new Hono<CatalogAuthoringEnv>();

  // Whether a scope is being promoted, and how far that is, whoever started it. It names no one and gives no
  // outcome: those stay with the job, which only its own operator reads. `promotion` is null before the first one.
  // `importing` says that an import of the scope has to end before a new promotion is taken.
  app.get("/scopes/:scopeRecordId/promotion", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "integration-job-read");
    if (permissionError) {
      return permissionError;
    }

    const scopeRecordId = c.req.param("scopeRecordId");
    const [promotion, newerCards, importing] = await Promise.all([
      services.getCatalogScopePromotion({ scopeRecordId, context: c.get("context") }),
      services.countNewerPromotedCards(scopeRecordId),
      services.isCatalogSetBeingImported(scopeRecordId),
    ]);
    return c.json<CatalogScopePromotionResponse>({ promotion, newerCards, importing });
  });

  return app;
}
