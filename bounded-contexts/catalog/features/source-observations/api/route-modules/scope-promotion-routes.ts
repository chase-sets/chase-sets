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
  app.get("/scopes/:scopeRecordId/promotion", async (c) => {
    const permissionError = requireCatalogIntegrationControlPlanePermission(c, "integration-job-read");
    if (permissionError) {
      return permissionError;
    }

    return c.json<CatalogScopePromotionResponse>({
      promotion: await services.getCatalogScopePromotion({
        scopeRecordId: c.req.param("scopeRecordId"),
        context: c.get("context"),
      }),
    });
  });

  return app;
}
