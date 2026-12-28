import { Hono } from "hono";
import { createHash } from "node:crypto";
import { bodyLimit } from "hono/body-limit";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { ChannelsApiEnv } from "../../../api";
import { HistoryFileError, parseHistoryFile } from "../domain/history-file";
import { historySummary } from "../read-model/history-summary";
import { recordHistoryFile } from "../read-model/history";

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
  app.use("/", bodyLimit({ maxSize: 262144 }));
  app.post("/", async (c) => {
    if (c.req.header("content-type")?.split(";")[0] !== "text/csv")
      return c.json({ error: { code: "invalid-input" } }, 415);
    let orders;
    try {
      orders = parseHistoryFile(await c.req.text());
    } catch (error) {
      if (!(error instanceof HistoryFileError)) throw error;
      return c.json({ error: { code: "invalid-history-file", ...error.problem } }, 400);
    }
    const accountId = c.get("actor").accountId;
    const attempt = c.req.header("Idempotency-Key");
    if (!attempt || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(attempt))
      return c.json({ error: { code: "invalid-input" } }, 400);
    const digest = createHash("sha256").update(JSON.stringify(orders)).digest("hex");
    const inserted = await withPgTransaction(pool, (db) => recordHistoryFile(db, accountId, orders, attempt, digest));
    if (inserted === null) return c.json({ error: { code: "attempt-conflict" } }, 409);
    return c.json({ inserted, unchanged: orders.length - inserted });
  });
  return app;
}
