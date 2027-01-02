import { Hono } from "hono";
import type { InventoryApiEnv } from "../../../api";
import { pageNumber } from "../../../support/runtime-support/page-query";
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
    if (group !== "needs-you" && group !== "awaiting-form" && group !== "excluded" && group !== "answered")
      return c.json(refused, 400);
    const limit = c.req.query("limit");
    if (pageNumber(limit, 0) === null) return c.json({ error: { code: "invalid_query" } }, 400);
    return c.json(
      await services.readReviewItems({
        accountId: c.get("actor").accountId,
        group,
        cursor: c.req.query("cursor") ?? null,
        ...(limit ? { limit: Number(limit) } : {}),
        // The awaiting list records this reviewer's look, which "the rest are raw" answers with.
        // The look is the reviewer's own, found by who they are: an address never names one.
        actorId: c.get("context")?.audit.performedByUserId || null,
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
      !(input.look === undefined || input.look === null || typeof input.look === "string")
    )
      return c.json(refused, 400);
    const result = await services.setFormAssertion({
      accountId: c.get("actor").accountId,
      actorId: c.get("context")?.audit.performedByUserId ?? "",
      assertion: input.assertion,
      revision: input.revision,
      look: input.look ?? null,
    });
    if (result.kind === "saved") return c.json(result);
    if (result.reason === "invalid") return c.json({ ...refused, reason: result.reason }, 400);
    // `unseen`: the look is not this reviewer's complete look under this statement, so the page asks
    // them to page through to the end; `changed`: the statement moved on, so it shows it as it is now.
    return c.json(
      {
        error: { code: result.reason === "unseen" ? "channel_sku_unseen" : "channel_sku_refused" },
        reason: result.reason,
      },
      409,
    );
  });

  /**
   * The seller's one answer for the printing questions on their page. It always says what became of
   * each listing: a listing that changed meanwhile or needs a look of its own is no failure of the rest.
   */
  app.post("/tcgplayer/confirm-printings", async (c) => {
    const input = body(await c.req.json().catch(() => null));
    const skus = Array.isArray(input?.skus) ? input.skus.map(body) : null;
    if (!skus?.every((sku) => typeof sku?.skuId === "string" && typeof sku.revision === "number"))
      return c.json(refused, 400);
    const result = await services.confirmPrintings({
      accountId: c.get("actor").accountId,
      skus: skus.map((sku) => ({ skuId: sku!.skuId as string, revision: sku!.revision as number })),
    });
    return result.kind === "confirmed" ? c.json(result) : c.json({ ...refused, reason: result.reason }, 400);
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
    if (result.kind === "answered") return c.json(result);
    // `another-printing`: the card holds the seller's SKUs of another printing, so asking again does not help.
    const code = result.reason === "another-printing" ? "channel_sku_another_printing" : refused.error.code;
    return c.json({ error: { code }, reason: result.reason }, 409);
  });

  /** Takes back the seller's answers about one listing and decides it afresh. */
  app.post("/tcgplayer/:skuId/start-over", async (c) => {
    const input = body(await c.req.json().catch(() => null));
    if (!input || typeof input.revision !== "number") return c.json(refused, 400);
    const result = await services.startOver({
      accountId: c.get("actor").accountId,
      skuId: c.req.param("skuId"),
      revision: input.revision,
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
