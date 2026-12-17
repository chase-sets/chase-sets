import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { withPgTransaction, type PgTransactionalPool } from "@chase-sets/event-core-postgres";
import type { InventoryApiEnv } from "../../../api";
import { LedgerInputError, ledgerTemplate, parseLedger } from "../domain/ledger";
import { LedgerConflict, ledgerSummary, stageLedger } from "../read-model/ledger";
import { activateCutoverBaseline, CutoverRefused, verifyCutoverShadow } from "../read-model/cutover";

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
export function ledgerRoutes(pool: PgTransactionalPool) {
  const app = new Hono<InventoryApiEnv>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    if (c.get("actor").accountId !== c.get("context")?.audit.forAccountId)
      return c.json({ error: { code: "forbidden" } }, 403);
    await next();
  });
  app.get("/template.csv", (c) =>
    c.text(ledgerTemplate, 200, {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="inventory-ledger.csv"',
    }),
  );
  app.get("/", async (c) => {
    const run = c.req.query("run") ?? null;
    const offset = Number(c.req.query("offset") ?? 0);
    const groupOffset = Number(c.req.query("groupOffset") ?? 0);
    if (
      (run !== null && !uuid.test(run)) ||
      [offset, groupOffset].some((n) => !Number.isSafeInteger(n) || n < 0 || n > 10_000_000)
    )
      return c.json({ error: { code: "invalid-page" } }, 400);
    const result = await withPgTransaction(
      pool,
      (db) => ledgerSummary(db, c.get("actor").accountId, run, offset, groupOffset),
      {
        isolationLevel: "repeatable read",
      },
    );
    return result ? c.json(result) : c.json({ error: { code: "missing-ledger" } }, 404);
  });
  app.post("/activate", async (c) => {
    let input: { runId?: unknown; oldWriterStopped?: unknown; stoppedAt?: unknown };
    try {
      input = await c.req.json();
    } catch {
      return c.json({ error: { code: "invalid-cutover" } }, 400);
    }
    const runId = input.runId;
    const oldWriterStopped = input.oldWriterStopped;
    if (typeof runId !== "string" || typeof oldWriterStopped !== "boolean")
      return c.json({ error: { code: "invalid-cutover" } }, 400);
    try {
      const baseline = await withPgTransaction(pool, (db) =>
        activateCutoverBaseline(db, {
          accountId: c.get("actor").accountId,
          runId,
          oldWriterStopped,
          stoppedAt: typeof input.stoppedAt === "string" ? input.stoppedAt : undefined,
        }),
      );
      return c.json({ baseline });
    } catch (error) {
      if (error instanceof CutoverRefused)
        return c.json({ error: { code: "cutover-refused", reason: error.reason, drift: error.drift } }, 409);
      throw error;
    }
  });
  app.post("/fence", async (c) => {
    let input: { shadowBatchId?: unknown };
    try {
      input = await c.req.json();
    } catch {
      return c.json({ error: { code: "invalid-cutover" } }, 400);
    }
    const shadowBatchId = input.shadowBatchId;
    if (typeof shadowBatchId !== "string" || shadowBatchId.length === 0)
      return c.json({ error: { code: "invalid-cutover" } }, 400);
    try {
      const baseline = await withPgTransaction(pool, (db) =>
        verifyCutoverShadow(db, { accountId: c.get("actor").accountId, shadowBatchId }),
      );
      return c.json({ baseline });
    } catch (error) {
      if (error instanceof CutoverRefused)
        return c.json({ error: { code: "cutover-refused", reason: error.reason, drift: error.drift } }, 409);
      throw error;
    }
  });
  app.use(
    "/",
    bodyLimit({
      maxSize: 8 * 1024 * 1024,
      onError: (c) => c.json({ error: { code: "invalid-ledger", reason: "file-limit" } }, 413),
    }),
  );
  app.post("/", async (c) => {
    const attempt = c.req.header("Inventory-Mutation-Attempt");
    if (!attempt || !uuid.test(attempt)) return c.json({ error: { code: "invalid-attempt" } }, 400);
    if (c.req.header("content-type")?.split(";")[0] !== "text/csv")
      return c.json({ error: { code: "invalid-file" } }, 415);
    let chunk;
    try {
      chunk = parseLedger(await c.req.text());
    } catch (e) {
      const detail = e instanceof LedgerInputError ? { row: e.row, reason: e.reason } : { row: 1, reason: "header" };
      return c.json({ error: { code: "invalid-ledger", ...detail } }, 400);
    }
    try {
      const receipt = await withPgTransaction(pool, (db) => stageLedger(db, c.get("actor").accountId, attempt, chunk));
      return c.json(receipt);
    } catch (error) {
      if (error instanceof LedgerConflict)
        return c.json(
          { error: { code: "ledger-conflict", reason: error.reason, part: error.part, records: error.records } },
          409,
        );
      throw error;
    }
  });
  return app;
}
