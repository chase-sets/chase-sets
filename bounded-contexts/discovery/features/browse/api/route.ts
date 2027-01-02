import { Hono } from "hono";
import { t } from "./localization/translator";
import type { DiscoveryBrowseServices } from "./runtime";

export function discoveryBrowseRoutes(services: DiscoveryBrowseServices) {
  const app = new Hono();

  app.get("/", async (c) => {
    const sets = await services.listSets();
    c.header("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    return c.json({ sets });
  });

  app.get("/:slug", async (c) => {
    const setPage = await services.getSetBySlug(c.req.param("slug"), c.req.query("edition") || null);

    if (!setPage) {
      return c.json(
        { error: { code: "not_found", message: t("discovery.features.browse.api.route.set.not.found") } },
        404,
      );
    }

    return c.json(setPage);
  });

  return app;
}
