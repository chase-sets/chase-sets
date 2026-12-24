import { Hono, type Context } from "hono";
import { z, ZodError } from "zod";
import type { MarketplaceApiEnv } from "../../../api";
import {
  UnlistedStockError,
  unlistedStockViews,
  type UnlistedStockErrorCode,
  type UnlistedStockServices,
} from "./runtime";

const statusByCode: Readonly<Record<UnlistedStockErrorCode, 400 | 409>> = {
  "invalid-request": 400,
  "review-changed": 409,
  "prices-expired": 409,
  "nothing-ready": 409,
};

export const unlistedStockRevisionSchema = z.number().int().positive();
export const unlistedStockPricesSchema = z
  .array(z.strictObject({ inventoryItemId: z.string().min(1), priceAmount: z.string().min(1).nullable() }))
  .min(1);
export const unlistedStockPageSchema = z.strictObject({
  view: z.enum(unlistedStockViews).default("ready"),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});
const startSchema = z.strictObject({});
const pricesSchema = z.strictObject({ revision: unlistedStockRevisionSchema, prices: unlistedStockPricesSchema });
const confirmSchema = z.strictObject({ revision: unlistedStockRevisionSchema });

export function createUnlistedStockRoutes(
  services: Pick<UnlistedStockServices, "read" | "listReviewItems" | "start" | "setPrices" | "confirm">,
) {
  const app = new Hono<MarketplaceApiEnv>();
  app.use("*", async (c, next) => {
    const actor = c.get("actor");
    if (!actor) return c.json({ error: { code: "authentication_required", message: "authentication_required" } }, 401);
    const permission = c.req.method === "POST" ? "listings.manage" : "listings.view";
    if (!actor.permissions.includes(permission))
      return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
    await next();
  });
  app.onError((error, c) => {
    if (error instanceof UnlistedStockError)
      return c.json({ error: { code: error.code, message: error.message } }, statusByCode[error.code]);
    if (error instanceof ZodError || error instanceof SyntaxError)
      return c.json({ error: { code: "invalid-request", message: "invalid-request" } }, 400);
    throw error;
  });

  const seller = (c: Context<MarketplaceApiEnv>) => c.get("actor")!.accountId;

  app.get("/", async (c) => c.json(await services.read(seller(c))));
  app.get("/items", async (c) => {
    const page = unlistedStockPageSchema.parse(c.req.query());
    return c.json({ items: await services.listReviewItems({ accountId: seller(c), ...page }) });
  });
  app.post("/", async (c) => {
    startSchema.parse(await c.req.json());
    return c.json(await services.start(seller(c)));
  });
  app.post("/prices", async (c) => {
    const body = pricesSchema.parse(await c.req.json());
    return c.json(await services.setPrices({ accountId: seller(c), ...body }));
  });
  app.post("/confirm", async (c) => {
    const { revision } = confirmSchema.parse(await c.req.json());
    return c.json(await services.confirm({ accountId: seller(c), revision }, c.get("context")!));
  });
  return app;
}
