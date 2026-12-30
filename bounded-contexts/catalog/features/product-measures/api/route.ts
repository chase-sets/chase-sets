import { Hono } from "hono";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { profileResponse, readArchive, readCreate, readPreview, readRevise } from "./profile-input";
import type { ProductMeasureProfileServices } from "./profiles";

export function productMeasureProfileRoutes(services: ProductMeasureProfileServices) {
  const app = new Hono<CatalogAuthoringEnv>();

  app.get("/", async (c) => {
    const items = await services.listProfiles();
    return c.json({ items, total: items.length, count: items.length });
  });

  app.post("/preview", async (c) => {
    const change = readPreview(await c.req.json().catch(() => ({})));
    return c.json(profileResponse(change.profileId, await services.previewProfile(change)));
  });

  app.post("/", async (c) => {
    const change = readCreate(await c.req.json().catch(() => ({})));
    return c.json(profileResponse(change.profileId, await services.changeProfile(change, c.get("context"))), 201);
  });

  app.put("/:id", async (c) => {
    const change = readRevise({ ...(await c.req.json().catch(() => ({}))), profileId: c.req.param("id") });
    return c.json(profileResponse(change.profileId, await services.changeProfile(change, c.get("context"))));
  });

  app.post("/:id/archive", async (c) => {
    const change = readArchive({ ...(await c.req.json().catch(() => ({}))), profileId: c.req.param("id") });
    return c.json(profileResponse(change.profileId, await services.changeProfile(change, c.get("context"))));
  });

  return app;
}
