import { Hono } from "hono";
import type { InventoryApiEnv } from "../../../api";
import type { StorageLocationServices } from "./runtime";
import type { AccountId } from "@chase-sets/primitives/typed-ids";

function parseShipFromAddress(value: unknown) {
  const source = value && typeof value === "object" ? (value as Record<string, unknown>) : {};

  return {
    name: String(source.name ?? ""),
    company: source.company == null ? null : String(source.company),
    line1: String(source.line1 ?? ""),
    line2: source.line2 == null ? null : String(source.line2),
    city: String(source.city ?? ""),
    state: String(source.state ?? ""),
    postalCode: String(source.postalCode ?? ""),
    country: String(source.country ?? "US"),
    phone: source.phone == null ? null : String(source.phone),
    email: source.email == null ? null : String(source.email),
  };
}

export function inventoryStorageLocationRoutes(services: StorageLocationServices) {
  const app = new Hono<InventoryApiEnv>();

  app.get("/", async (c) => {
    const actor = c.get("actor");
    const limit = c.req.query("limit");
    if (limit !== undefined && !/^(?:[1-9]|[1-9]\d|1\d\d|2[0-4]\d|250)$/.test(limit)) {
      return c.json({ error: { code: "invalid-request", message: "invalid-request" } }, 400);
    }
    const asked = { accountId: actor.accountId, includeArchived: c.req.query("includeArchived") === "true" };
    const items = await services.listStorageLocations({
      ...asked,
      ...(limit === undefined ? {} : { limit: Number(limit) }),
    });

    return c.json({
      items,
      // A full page may have left places out; any other is all of them.
      total: items.length === Number(limit) ? await services.countStorageLocations(asked) : items.length,
      count: items.length,
    });
  });

  app.post("/", async (c) => {
    const actor = c.get("actor");
    const body = await c.req.json();
    const result = await services.createStorageLocation(
      {
        accountId: actor.accountId as AccountId,
        name: String(body.name ?? ""),
        description: typeof body.description === "string" ? body.description : null,
        shipFromCode: String(body.shipFromCode ?? ""),
        shipFromAddress: parseShipFromAddress(body.shipFromAddress),
      },
      c.get("context"),
    );

    return c.json(
      {
        id: result.storageLocationId,
        version: result.version,
      },
      201,
    );
  });

  app.patch("/:id", async (c) => {
    const actor = c.get("actor");
    const body = await c.req.json();
    const result = await services.updateStorageLocation(
      {
        storageLocationId: c.req.param("id"),
        accountId: actor.accountId,
        name: String(body.name ?? ""),
        description: typeof body.description === "string" ? body.description : null,
        shipFromCode: String(body.shipFromCode ?? ""),
        shipFromAddress: parseShipFromAddress(body.shipFromAddress),
        isArchived: Boolean(body.isArchived),
      },
      c.get("context"),
    );

    return c.json({
      id: result.storageLocationId,
      version: result.version,
    });
  });

  return app;
}
