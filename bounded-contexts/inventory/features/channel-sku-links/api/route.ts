import { Hono } from "hono";
import type { InventoryApiEnv } from "../../../api";
import type { InventoryChannelSkuLinkServices } from "./runtime";

function body(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The review screen renders its own localized copy from the code and reason; the API carries no text. */
const refused = { error: { code: "channel_sku_refused" } } as const;

/** Seller review of channel SKUs: a summary, then the items on demand, each with one action. */
export function inventoryChannelSkuLinkRoutes(services: InventoryChannelSkuLinkServices) {
  const app = new Hono<InventoryApiEnv>();

  app.get("/", async (c) => c.json({ review: await services.readReview({ accountId: c.get("actor").accountId }) }));

  app.get("/items", async (c) => {
    const group = c.req.query("group");
    if (group !== "needs-you" && group !== "awaiting-form" && group !== "excluded") return c.json(refused, 400);
    const limit = c.req.query("limit");
    return c.json(
      await services.readReviewItems({
        accountId: c.get("actor").accountId,
        group,
        cursor: c.req.query("cursor") ?? null,
        ...(limit ? { limit: Number(limit) } : {}),
      }),
    );
  });

  /** The seller's one answer for all their TCGplayer listings' form; `null` revokes it. */
  app.post("/tcgplayer/form", async (c) => {
    const input = body(await c.req.json().catch(() => null));
    if (
      !input ||
      !(input.assertion === null || typeof input.assertion === "string") ||
      typeof input.revision !== "number" ||
      !(input.seenSince === undefined || input.seenSince === null || typeof input.seenSince === "string")
    )
      return c.json(refused, 400);
    const result = await services.setFormAssertion({
      accountId: c.get("actor").accountId,
      actorId: c.get("context")?.audit.performedByUserId ?? "",
      assertion: input.assertion,
      revision: input.revision,
      seenSince: input.seenSince ?? null,
    });
    if (result.kind === "saved") return c.json(result);
    // `unseen`: SKUs were held on the question after the seller began looking; the page reloads them.
    return c.json({ ...refused, reason: result.reason }, result.reason === "invalid" ? 400 : 409);
  });

  app.post("/tcgplayer/:skuId/answer", async (c) => {
    const input = body(await c.req.json().catch(() => null));
    if (!input || typeof input.optionId !== "string" || typeof input.revision !== "number") return c.json(refused, 400);
    const result = await services.answer({
      accountId: c.get("actor").accountId,
      skuId: c.req.param("skuId"),
      revision: input.revision,
      optionId: input.optionId,
    });
    return result.kind === "answered" ? c.json(result) : c.json({ ...refused, reason: result.reason }, 409);
  });

  app.post("/tcgplayer/:skuId/ignore", async (c) => {
    const input = body(await c.req.json().catch(() => null));
    if (!input || typeof input.ignored !== "boolean" || typeof input.revision !== "number") return c.json(refused, 400);
    const result = await services.setIgnored({
      accountId: c.get("actor").accountId,
      skuId: c.req.param("skuId"),
      revision: input.revision,
      ignored: input.ignored,
    });
    return result.kind === "saved" ? c.json(result) : c.json({ ...refused, reason: result.reason }, 409);
  });

  return app;
}
