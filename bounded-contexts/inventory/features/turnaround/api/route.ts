import { Hono } from "hono";
import type { InventoryApiEnv } from "../../../api";
import type { TurnaroundServices } from "./runtime";

/** `GET /api/inventory/turnaround`: only ever the signed-in seller's own facts. */
export function inventoryTurnaroundRoutes(turnaround: Pick<TurnaroundServices, "report">) {
  const app = new Hono<InventoryApiEnv>();

  app.get("/", async (c) => {
    const actor = c.get("actor");
    return c.json(await turnaround.report(actor.accountId));
  });

  return app;
}
