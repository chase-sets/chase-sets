import { Hono } from "hono";
import { t } from "@chase-sets/localization";
import { truncateDiscoverySearchQuery } from "../domain/normalization";
import type { DiscoveryCardSets } from "../read-model/card-sets";

const MAX_CARD_SET_ITEMS = 50;

export type DiscoveryCardSetsServices = Readonly<{
  readCardSets: (catalogItemIds: readonly string[], title: string) => Promise<DiscoveryCardSets>;
}>;

/** Two segments, so that no host takes the path for an item's id. */
export function discoveryCardSetsRoutes(services: DiscoveryCardSetsServices) {
  const app = new Hono();

  app.get("/cards/sets", async (c) => {
    const ids = (c.req.query("catalogItemIds") ?? "").split(",").map((id) => id.trim());
    const catalogItemIds = [...new Set(ids.filter(Boolean))];
    if (catalogItemIds.length === 0 || catalogItemIds.length > MAX_CARD_SET_ITEMS) {
      const message = t("discovery.features.search.api.route.card.sets.count");
      return c.json({ error: { code: "validation_failed", message } }, 400);
    }

    const sets = await services.readCardSets(catalogItemIds, truncateDiscoverySearchQuery(c.req.query("title") ?? ""));
    c.header("Cache-Control", "public, max-age=60, stale-while-revalidate=300");
    return c.json(sets);
  });

  return app;
}
