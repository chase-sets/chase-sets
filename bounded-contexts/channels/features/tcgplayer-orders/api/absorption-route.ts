import { Hono } from "hono";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ChannelsApiEnv } from "../../../api";
import { assertClosedRecord } from "../../connections/domain/validation";
import { historyReference } from "../domain/history";
import { readAutomaticSalesStatus, setSaleAbsorption } from "../read-model/absorption";
import { answerOrderToCheck, type OrderCheckAnswer } from "../read-model/orders-to-check";

/**
 * The seller's automatic-sales switch for one TCGplayer connection. Turning it on fixes the cutoff
 * from which order-history details record sales; the response is the committed cutoff with what
 * the connection's order reads show (`TcgplayerAutomaticSalesStatus`), read and answered alike.
 * An answer for one of the orders to check answers the same status.
 */
export function automaticSalesRoutes(pool: PgTransactionalPool) {
  const app = new Hono<ChannelsApiEnv>();
  for (const path of ["/:connectionId/automatic-sales", "/:connectionId/orders-to-check"])
    app.use(path, async (c, next) => {
      const { permissions } = c.get("actor");
      if (!permissions.includes("orders.view") || (c.req.method === "POST" && !permissions.includes("orders.manage")))
        return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
      c.header("Cache-Control", "no-store");
      return next();
    });
  app.get("/:connectionId/automatic-sales", async (c) => {
    const status = await readAutomaticSalesStatus(pool, {
      accountId: c.get("actor").accountId,
      connectionId: c.req.param("connectionId"),
    });
    return status ? c.json(status) : c.json({ error: { code: "connection-not-found" } }, 404);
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
    const scope = { accountId: c.get("actor").accountId, connectionId: c.req.param("connectionId") };
    const change = await withPgTransaction(pool, async (db) => {
      const set = await setSaleAbsorption(db, { ...scope, enabled }, new Date());
      // The committed cutoff, read under the cutoff lock with the reads it answers beside.
      return set.kind === "state"
        ? { kind: "status" as const, status: await readAutomaticSalesStatus(db, scope) }
        : set;
    });
    if (change.kind === "status" && change.status) return c.json(change.status);
    const code = change.kind === "status" ? "connection-not-found" : change.kind;
    return c.json({ error: { code } }, code === "connection-not-found" ? 404 : 409);
  });
  app.post("/:connectionId/orders-to-check", async (c) => {
    const answer = parseAnswer(await c.req.json().catch(() => null));
    if (!answer) return c.json({ error: { code: "invalid-input" } }, 400);
    const scope = { accountId: c.get("actor").accountId, connectionId: c.req.param("connectionId") };
    const outcome = await withPgTransaction(pool, (db) => answerOrderToCheck(db, scope, answer, new Date()));
    if (outcome === "busy") return c.json({ error: { code: "order-busy" } }, 409);
    const status = outcome === "answered" ? await readAutomaticSalesStatus(pool, scope) : null;
    return status ? c.json(status) : c.json({ error: { code: "connection-not-found" } }, 404);
  });
  return app;
}

function parseAnswer(value: unknown): OrderCheckAnswer | null {
  try {
    const named = ["productId", "skuId", "inventoryItemId"] as const;
    assertClosedRecord(value, ["orderNumber", "outcome", ...named], "order answer");
    const { orderNumber, outcome } = value;
    historyReference(orderNumber);
    if (outcome === "card") {
      const [productId, skuId, inventoryItemId] = named.map((name) => value[name]);
      return typeof productId === "string" && typeof skuId === "string" && typeof inventoryItemId === "string"
        ? { orderNumber, outcome, productId, skuId, inventoryItemId }
        : null;
    }
    if (named.some((name) => name in value)) return null;
    return outcome === "handled" || outcome === "record" ? { orderNumber, outcome } : null;
  } catch {
    return null;
  }
}
