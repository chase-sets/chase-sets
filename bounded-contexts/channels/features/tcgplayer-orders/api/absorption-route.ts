import { Hono } from "hono";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ChannelsApiEnv } from "../../../api";
import { assertClosedRecord } from "../../connections/domain/validation";
import { readSaleAbsorptionState, setSaleAbsorption } from "../read-model/absorption";

/**
 * The seller's automatic-sales switch for one TCGplayer connection. Turning it on fixes the cutoff
 * from which order-history details record sales; the response is the committed cutoff.
 */
export function automaticSalesRoutes(pool: PgTransactionalPool) {
  const app = new Hono<ChannelsApiEnv>();
  app.use("/:connectionId/automatic-sales", async (c, next) => {
    const { permissions } = c.get("actor");
    if (!permissions.includes("orders.view") || (c.req.method === "POST" && !permissions.includes("orders.manage")))
      return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
    c.header("Cache-Control", "no-store");
    return next();
  });
  app.get("/:connectionId/automatic-sales", async (c) => {
    const state = await readSaleAbsorptionState(pool, {
      accountId: c.get("actor").accountId,
      connectionId: c.req.param("connectionId"),
    });
    return state ? c.json(state) : c.json({ error: { code: "connection-not-found" } }, 404);
  });
  app.post("/:connectionId/automatic-sales", async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    let enabled: boolean;
    try {
      assertClosedRecord(body, ["enabled"], "automatic sales request");
      if (typeof body.enabled !== "boolean") throw new Error("enabled must be a boolean.");
      enabled = body.enabled;
    } catch {
      return c.json({ error: { code: "invalid-input" } }, 400);
    }
    const change = await withPgTransaction(pool, (db) =>
      setSaleAbsorption(
        db,
        { accountId: c.get("actor").accountId, connectionId: c.req.param("connectionId"), enabled },
        new Date(),
      ),
    );
    if (change.kind === "state") return c.json(change.state);
    return c.json({ error: { code: change.kind } }, change.kind === "connection-not-found" ? 404 : 409);
  });
  return app;
}
