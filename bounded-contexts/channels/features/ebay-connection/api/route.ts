import { Hono } from "hono";
import type { ChannelsApiEnv } from "../../../api";
import { EbayConnectionError } from "../domain/oauth";
import type { EbayConnectionServices } from "./runtime";
import type { EbaySellerSetupServices } from "./setup-runtime";
import { EbaySetupError } from "../domain/setup-material";
import { ChannelConnectionError } from "../../connections/domain/contracts";
import type { EbayOrderServices } from "../../ebay-orders/api/runtime";
import type { EbayNewListingServices } from "../../ebay-publication/api/new-listings";
import type { EbayListingLabelServices } from "../../ebay-listing-labels/api/runtime";
import type { EbayListingStockServices } from "../../ebay-listing-stock/api/runtime";
import type { EbayListingPhotoServices } from "../../ebay-listing-photos/api/runtime";
import type { EbayCardOriginServices } from "../../ebay-card-origins/api/runtime";

export function createEbayConnectionRoutes(
  service: EbayConnectionServices,
  setup?: EbaySellerSetupServices,
  orders?: EbayOrderServices,
  listings?: EbayNewListingServices,
  labels?: EbayListingLabelServices,
  stock?: EbayListingStockServices,
  photos?: EbayListingPhotoServices,
  origins?: EbayCardOriginServices,
) {
  const app = new Hono<ChannelsApiEnv>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  app.get("/consent", (c) => {
    if (!service.enabled) return c.json({ error: { code: "unavailable" } }, 404);
    const query = new URL(c.req.url).searchParams;
    if (
      [...query.keys()].some((key) => key !== "publication") ||
      query.getAll("publication").length > 1 ||
      ![null, "true", "false"].includes(query.get("publication"))
    )
      return c.json({ error: { code: "invalid-request" } }, 400);
    return c.json(service.consent(query.get("publication") === "true"));
  });
  app.post("/start", async (c) => {
    try {
      const value: unknown = await c.req.json();
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).some((key) => !["publication", "connectionId"].includes(key))
      )
        throw new EbayConnectionError("invalid-request");
      const publication = Reflect.get(value, "publication"),
        connectionId = Reflect.get(value, "connectionId");
      if (typeof publication !== "boolean" || !(connectionId === null || typeof connectionId === "string"))
        throw new EbayConnectionError("invalid-request");
      return c.json(await service.start(c.get("actor").accountId, publication, connectionId));
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/callback", async (c) => {
    try {
      const value: unknown = await c.req.json();
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).length !== 2 ||
        typeof Reflect.get(value, "state") !== "string" ||
        typeof Reflect.get(value, "code") !== "string"
      )
        throw new EbayConnectionError("invalid-request");
      return c.json(
        await service.callback(
          c.get("actor").accountId,
          Reflect.get(value, "state"),
          Reflect.get(value, "code"),
          c.get("context"),
        ),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/declined", async (c) => {
    try {
      const value: unknown = await c.req.json();
      if (
        !value ||
        typeof value !== "object" ||
        Object.keys(value).length !== 1 ||
        typeof Reflect.get(value, "state") !== "string"
      )
        throw new EbayConnectionError("invalid-request");
      await service.consume(c.get("actor").accountId, Reflect.get(value, "state"));
      return c.json({});
    } catch (error) {
      return safeError(error);
    }
  });
  // Cards added from eBay listings that sold or ended. They outlive the connection they came from.
  app.get("/missing-cards", async (c) => {
    if (!c.get("actor").permissions.includes("channels.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!origins) throw new EbayConnectionError("unavailable");
      return c.json(await origins.missingCards(c.get("actor").accountId));
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/missing-cards", async (c) => {
    // It puts paused listings back on sale.
    if (!["channels.manage", "listings.manage"].every((needed) => c.get("actor").permissions.includes(needed)))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!origins) throw new EbayConnectionError("unavailable");
      return c.json(await origins.confirmStillHere(c.get("actor").accountId, await c.req.json()));
    } catch (error) {
      return safeError(error);
    }
  });
  app.get("/connections/:id", async (c) => {
    try {
      const target = { accountId: c.get("actor").accountId, connectionId: c.req.param("id") };
      const detail = await service.detail(target);
      if (!detail) return c.json(null);
      const sales = c.get("actor").permissions.includes("orders.view") ? await orders?.salesStatus(target) : null;
      return c.json({ ...detail, authorizationAvailable: service.enabled, sales: sales ?? null });
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/connections/:id/orders/checked", async (c) => {
    const { permissions } = c.get("actor");
    if (!permissions.includes("orders.view") || !permissions.includes("orders.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!orders) throw new EbayConnectionError("unavailable");
      const target = { accountId: c.get("actor").accountId, connectionId: c.req.param("id") };
      const sales = await orders.answerOrder(target, await c.req.json());
      return c.json({ authorizationAvailable: service.enabled, sales });
    } catch (error) {
      return safeError(error);
    }
  });
  app.get("/connections/:id/listing-matches", async (c) => {
    if (!c.get("actor").permissions.includes("channels.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!setup) throw new EbayConnectionError("unavailable");
      return c.json(
        await setup.listingMatches({ accountId: c.get("actor").accountId, connectionId: c.req.param("id") }),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/connections/:id/listing-matches", async (c) => {
    try {
      if (!setup) throw new EbayConnectionError("unavailable");
      return c.json(
        await setup.listingMatches(
          { accountId: c.get("actor").accountId, connectionId: c.req.param("id") },
          { value: await c.req.json(), context: c.get("context") },
        ),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.get("/connections/:id/new-listings", async (c) => {
    if (!c.get("actor").permissions.includes("channels.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!listings) throw new EbayConnectionError("unavailable");
      return c.json(
        await listings.newListings({ accountId: c.get("actor").accountId, connectionId: c.req.param("id") }),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/connections/:id/new-listings", async (c) => {
    try {
      if (!listings) throw new EbayConnectionError("unavailable");
      return c.json(
        await listings.newListings(
          { accountId: c.get("actor").accountId, connectionId: c.req.param("id") },
          { value: await c.req.json(), context: c.get("context") },
        ),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.get("/connections/:id/listing-labels", async (c) => {
    if (!c.get("actor").permissions.includes("channels.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!labels) throw new EbayConnectionError("unavailable");
      return c.json(
        await labels.listingLabels({ accountId: c.get("actor").accountId, connectionId: c.req.param("id") }),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/connections/:id/listing-labels", async (c) => {
    try {
      if (!labels) throw new EbayConnectionError("unavailable");
      return c.json(
        await labels.listingLabels(
          { accountId: c.get("actor").accountId, connectionId: c.req.param("id") },
          { value: await c.req.json(), context: c.get("context") },
        ),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.get("/connections/:id/listing-stock", async (c) => {
    if (!c.get("actor").permissions.includes("channels.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!stock) throw new EbayConnectionError("unavailable");
      return c.json(await stock.listingStock({ accountId: c.get("actor").accountId, connectionId: c.req.param("id") }));
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/connections/:id/listing-stock", async (c) => {
    // It adds inventory items and draft listings, so it takes what each of those takes.
    const { permissions } = c.get("actor");
    if (!permissions.includes("inventory.manage") || !permissions.includes("listings.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!stock) throw new EbayConnectionError("unavailable");
      return c.json(
        await stock.listingStock(
          { accountId: c.get("actor").accountId, connectionId: c.req.param("id") },
          { value: await c.req.json(), context: c.get("context") },
        ),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.get("/connections/:id/listing-photos", async (c) => {
    if (!c.get("actor").permissions.includes("channels.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!photos) throw new EbayConnectionError("unavailable");
      const query = new URL(c.req.url).searchParams;
      const page = query.get("page") ?? "1";
      if (
        query.getAll("page").length > 1 ||
        [...query.keys()].some((key) => key !== "page") ||
        !/^[1-9]\d{0,3}$/u.test(page)
      )
        throw new EbayConnectionError("invalid-request");
      return c.json(
        await photos.listingPhotos(
          { accountId: c.get("actor").accountId, connectionId: c.req.param("id") },
          Number(page),
        ),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/connections/:id/listing-photos", async (c) => {
    // It changes the draft listings of inventory items, so it takes what adding those cards takes.
    const { permissions } = c.get("actor");
    if (!permissions.includes("inventory.manage") || !permissions.includes("listings.manage"))
      return c.json({ error: { code: "authorization_forbidden" } }, 403);
    try {
      if (!photos) throw new EbayConnectionError("unavailable");
      return c.json(
        await photos.listingPhotos({ accountId: c.get("actor").accountId, connectionId: c.req.param("id") }, 1, {
          value: await c.req.json(),
          context: c.get("context"),
        }),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  app.get("/connections/:id/setup", async (c) => {
    try {
      if (!setup) throw new EbayConnectionError("unavailable");
      return c.json(await setup.load({ accountId: c.get("actor").accountId, connectionId: c.req.param("id") }));
    } catch (error) {
      return safeError(error);
    }
  });
  app.post("/connections/:id/setup", async (c) => {
    try {
      if (!setup) throw new EbayConnectionError("unavailable");
      return c.json(
        await setup.select(
          { accountId: c.get("actor").accountId, connectionId: c.req.param("id") },
          await c.req.json(),
          c.get("context"),
        ),
      );
    } catch (error) {
      return safeError(error);
    }
  });
  return app;
}
function safeError(error: unknown) {
  return Response.json(
    {
      error: {
        code:
          error instanceof EbayConnectionError ||
          error instanceof EbaySetupError ||
          error instanceof ChannelConnectionError
            ? error.code
            : "unavailable",
      },
    },
    { status: 409, headers: { "Cache-Control": "no-store" } },
  );
}
