import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ChannelsApiEnv } from "../../../api";
import { parseHistoryFile } from "../domain/history-file";
import { historySummary } from "../read-model/history-summary";
import { recordHistory } from "../read-model/history";

export function historyRoutes(pool: PgTransactionalPool) {
  const app = new Hono<ChannelsApiEnv>();
  app.use("*", async (c, next) => {
    const { permissions } = c.get("actor");
    if (
      !permissions.includes("orders.view") ||
      !permissions.includes("listings.view") ||
      (c.req.method === "POST" && !permissions.includes("orders.manage"))
    )
      return c.json({ error: { code: "authorization_forbidden", message: "authorization_forbidden" } }, 403);
    c.header("Cache-Control", "no-store");
    return next();
  });
  app.get("/", async (c) => {
    const offset = Number(c.req.query("offset") ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000)
      return c.json({ error: { code: "invalid-input" } }, 400);
    return c.json(await historySummary(pool, c.get("actor").accountId, offset));
  });
  app.post("/", bodyLimit({ maxSize: 262144 }), async (c) => {
    if (c.req.header("content-type")?.split(";")[0] !== "text/csv")
      return c.json({ error: { code: "invalid-input" } }, 415);
    let orders;
    try {
      orders = parseHistoryFile(await c.req.text());
    } catch {
      return c.json({ error: { code: "invalid-history-file" } }, 400);
    }
    const accountId = c.get("actor").accountId;
    const inserted = await withPgTransaction(pool, async (db) => {
      let count = 0;
      const now = new Date();
      for (const order of orders) count += await recordHistory(db, accountId, order, now, null);
      return count;
    });
    return c.json({ inserted, unchanged: orders.length - inserted });
  });
  return app;
}
